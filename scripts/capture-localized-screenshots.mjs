#!/usr/bin/env node
/**
 * Captures genuine localized screenshots & hero banners for all 5 README languages
 * (en, zh-CN, zh-TW, ja, ko) plus site/og.png directly from live @rokbot/host + @rokbot/web-ui.
 */
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(SCRIPT_DIR, '..');
const CHROME = process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const HOST_CLI = path.join(REPO, 'packages/host/dist/cli.standalone.mjs');
const WEB_DIST = path.join(REPO, 'packages/web-ui/dist');
const LOGO_PNG = path.join(REPO, 'packages/design-tokens/assets/logo/rokbot-icon-512.png');
const OUT_ROOT = path.join(REPO, 'docs/assets/screenshots');
const SITE_OG_PATH = path.join(REPO, 'site/og.png');
const SOCIAL_PREVIEW_PATH = path.join(REPO, 'docs/assets/social-preview.png');
const PW = 'ShotPass2026!';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const LOCALE_CONTENT = {
  en: {
    expectText: ['Default Model', 'Usage', 'Plugins & Connectors'],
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
    expectText: ['默认模型', '用量统计', '插件与连接器'],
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
    expectText: ['預設模型', '用量', '外掛與連接器'],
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
    expectText: ['デフォルトモデル', '使用量', 'プラグインとコネクタ'],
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
    expectText: ['기본 모델', '사용량', '플러그인 및 커넥터'],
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
    background: #faf9f6;
    color: #111318;
    padding: 28px;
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

class CDP {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.id = 0;
    this.pending = new Map();
  }
  async connect() {
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', reject, { once: true });
    });
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      }
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression) {
    const res = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (res.exceptionDetails) throw new Error(`Eval error: ${JSON.stringify(res.exceptionDetails)}`);
    return res.result?.value;
  }
  async close() {
    try { this.ws.close(); } catch {}
  }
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
            provider_id, model, unit_cost = models[i % len(models)]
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

function pngBufferToWebp(pngBuf, outPath, targetWidth, quality = 88) {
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

async function captureLocale(locale, idx) {
  const spec = LOCALE_CONTENT[locale];
  const port = 19210 + idx;
  const cdpPort = 9310 + idx;
  const baseUrl = `http://127.0.0.1:${port}`;
  const dataDir = `/tmp/rokbot-shots-${locale}-${process.pid}`;
  const profileDir = `/tmp/rokbot-chrome-shots-${locale}-${process.pid}`;
  const outDir = path.join(OUT_ROOT, locale);

  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.rmSync(profileDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  console.log(`\n=== Capturing locale: ${locale} (port ${port}) ===`);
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

  let chromeProc = null;
  let cdp = null;
  try {
    await waitForHttp(`${baseUrl}/web/`, 20000);
    const loginRes = await api(baseUrl, '/connect/login', null, { username: 'admin', password: PW, deviceName: `Shot-${locale}` });
    const token = loginRes.json?.token;
    const userId = loginRes.json?.user?.id || 'admin';
    if (!token) throw new Error(`Login failed for ${locale}: ${loginRes.text}`);

    const botReplies = {};
    let novaId = null;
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
        if (canvasId) {
          reply = reply.replace('{{CANVAS_LINK}}', `rokbot://app/v1/canvas/${canvasId}`);
        } else {
          reply = reply.replace('{{CANVAS_LINK}}', '');
        }
      }
      botReplies[agent.id] = reply;
      await api(baseUrl, '/api/sendPrompt', token, {
        agentId: agent.id,
        clientNonce: `shot-${locale}-${b.name}-${Date.now()}`,
        prompt: b.prompt,
      });
    }
    await sleep(2600);
    patchDbAndSeedUsage(dataDir, botReplies, userId, novaId || Object.keys(botReplies)[0]);

    chromeProc = spawn(CHROME, [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--host-resolver-rules=MAP updates.rokbot.cosfoc.com 127.0.0.1',
      `--user-data-dir=${profileDir}`,
      `--remote-debugging-port=${cdpPort}`,
      '--window-size=1440,900',
      'about:blank',
    ], { stdio: 'ignore' });

    await waitForHttp(`http://127.0.0.1:${cdpPort}/json/version`, 15000);
    const tabs = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
    const pageTab = tabs.find((t) => t.type === 'page') || tabs[0];
    cdp = new CDP(pageTab.webSocketDebuggerUrl);
    await cdp.connect();
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Network.enable');
    await cdp.send('Network.setBlockedURLs', { urls: ['*updates.rokbot.cosfoc.com*'] });
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `
        try {
          localStorage.setItem('rb:global:locale', ${JSON.stringify(locale)});
          localStorage.setItem('rb:global:appearance', 'light');
          localStorage.setItem('rokbot.defaultAvatarStyle', 'orb');
          localStorage.setItem('rokbot.onboardingDone', '1');
        } catch {}
      `,
    });

    await cdp.send('Page.navigate', { url: `${baseUrl}/web/` });
    await sleep(1800);
    await cdp.eval(`(() => {
      const btn = Array.from(document.querySelectorAll('button')).find(b => /connect to host|连接|連線|接続|연결/i.test(b.textContent || ''));
      if (btn) btn.click();
    })()`);
    await sleep(700);
    await cdp.eval(`(() => {
      const setVal = (sel, val) => {
        const el = document.querySelector(sel);
        if (!el) return;
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        setter.call(el, val);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      };
      setVal('[data-testid="login-host-input"]', ${JSON.stringify(baseUrl)});
      setVal('[data-testid="login-username-input"]', 'admin');
      setVal('[data-testid="login-password-input"]', ${JSON.stringify(PW)});
    })()`);
    await sleep(250);
    await cdp.eval(`document.querySelector('[data-testid="login-submit-btn"]')?.click()`);
    await sleep(2800);

    // Dismiss onboarding if present
    await cdp.eval(`(() => {
      const skip = Array.from(document.querySelectorAll('button')).find(b => /^(skip|got it|done|not now|跳过|略過|スキップ|건너뛰기)$/i.test((b.textContent || '').trim()));
      if (skip) skip.click();
    })()`);
    await sleep(500);

    // Select Nova bot
    await cdp.eval(`(() => {
      const el = Array.from(document.querySelectorAll('button, div, [role="button"]')).find(e => (e.textContent || '').trim().startsWith('Nova') && e.getBoundingClientRect().left < 340);
      if (el) el.click();
    })()`);
    await sleep(1400);

    // Ensure locale pack loaded by checking bot chat scroll to bottom
    await cdp.eval(`(() => {
      const scrollers = Array.from(document.querySelectorAll('div, main')).filter(el => {
        const s = getComputedStyle(el);
        return (s.overflowY === 'auto' || s.overflowY === 'scroll') && el.scrollHeight > el.clientHeight + 40;
      });
      const chat = scrollers.sort((a, b) => b.clientWidth - a.clientWidth)[0];
      if (chat) chat.scrollTop = chat.scrollHeight;
    })()`);
    await sleep(600);

    // 1. desktop-chat.webp
    const dChat = await cdp.send('Page.captureScreenshot', { format: 'png' });
    pngBufferToWebp(Buffer.from(dChat.data, 'base64'), path.join(outDir, 'desktop-chat.webp'), 1440, 88);
    console.log(`  saved ${locale}/desktop-chat.webp`);

    // 2. canvas-share.webp
    const openedCanvas = await cdp.eval(`(() => {
      const card = document.querySelector('[data-testid="canvas-preview-card"]') || Array.from(document.querySelectorAll('button')).find(b => (b.textContent || '').includes(${JSON.stringify(spec.canvas.title)}) || /open|打开|開啟|開く|열기/i.test((b.textContent || '').trim()) && b.getBoundingClientRect().left > 280 && b.getBoundingClientRect().right < 1150);
      if (card) { card.click(); return true; }
      return false;
    })()`);
    console.log(`  opened canvas modal: ${openedCanvas}`);
    await sleep(1100);
    // Open Share popover inside Canvas viewer if button exists
    await cdp.eval(`(() => {
      const btn = Array.from(document.querySelectorAll('[role="dialog"] button, button')).find(b => /^(share|分享|共有|공유)$/i.test((b.textContent || '').trim()));
      if (btn) btn.click();
    })()`);
    await sleep(500);
    const cShot = await cdp.send('Page.captureScreenshot', { format: 'png' });
    pngBufferToWebp(Buffer.from(cShot.data, 'base64'), path.join(outDir, 'canvas-share.webp'), 1440, 88);
    console.log(`  saved ${locale}/canvas-share.webp`);

    // Close Canvas modal
    await cdp.eval(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));`);
    await sleep(300);
    await cdp.eval(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));`);
    await sleep(400);

    // 3. usage-analytics.webp
    await cdp.eval(`(() => {
      const btn = document.querySelector('[data-testid="settings-btn"], button[title*="Settings" i], button[aria-label*="Settings" i], button[aria-label*="设置"], button[aria-label*="設定"], button[aria-label*="설정"]');
      if (btn) btn.click();
    })()`);
    await sleep(900);
    await cdp.eval(`document.querySelector('[data-testid="settings-nav-usage"]')?.click()`);
    await sleep(1600);
    await cdp.eval(`(() => {
      const btns = Array.from(document.querySelectorAll('[data-testid="settings-panel-usage"] button'));
      const globalBtn = btns.find(b => /global|全局|全域|全体|전체/i.test((b.textContent || '').trim()));
      if (globalBtn) globalBtn.click();
    })()`);
    await sleep(800);
    const navLabels = await cdp.eval(`Array.from(document.querySelectorAll('[data-testid^="settings-nav-"]')).map(el => (el.textContent || '').trim())`);
    console.log(`  settings nav labels (${locale}):`, navLabels.slice(0, 10).join(' | '));
    for (const expected of spec.expectText) {
      if (!navLabels.some((t) => t.includes(expected))) {
        console.warn(`  WARN: expected settings nav label "${expected}" not found in ${locale}:`, navLabels);
      }
    }
    const uShot = await cdp.send('Page.captureScreenshot', { format: 'png' });
    pngBufferToWebp(Buffer.from(uShot.data, 'base64'), path.join(outDir, 'usage-analytics.webp'), 1440, 88);
    console.log(`  saved ${locale}/usage-analytics.webp`);

    // 4. plugins-marketplace.webp
    await cdp.eval(`document.querySelector('[data-testid="settings-nav-connectors"]')?.click()`);
    await sleep(1200);
    const pShot = await cdp.send('Page.captureScreenshot', { format: 'png' });
    pngBufferToWebp(Buffer.from(pShot.data, 'base64'), path.join(outDir, 'plugins-marketplace.webp'), 1440, 88);
    console.log(`  saved ${locale}/plugins-marketplace.webp`);

    // Close settings modal
    await cdp.eval(`document.querySelector('[data-testid="settings-close-btn"]')?.click()`);
    await sleep(500);

    // 5. mobile-chat.webp (390x844)
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await sleep(700);
    await cdp.eval(`(() => {
      const scrollers = Array.from(document.querySelectorAll('div, main')).filter(el => {
        const s = getComputedStyle(el);
        return (s.overflowY === 'auto' || s.overflowY === 'scroll') && el.scrollHeight > el.clientHeight + 40;
      });
      const chat = scrollers.sort((a, b) => b.clientWidth - a.clientWidth)[0];
      if (chat) chat.scrollTop = chat.scrollHeight;
    })()`);
    await sleep(400);
    const mChat = await cdp.send('Page.captureScreenshot', { format: 'png' });
    pngBufferToWebp(Buffer.from(mChat.data, 'base64'), path.join(outDir, 'mobile-chat.webp'), 780, 88);
    console.log(`  saved ${locale}/mobile-chat.webp`);

    // 6. mobile-workspace.webp (open sidebar/bot roster on mobile)
    const openedDrawer = await cdp.eval(`(() => {
      const candidates = Array.from(document.querySelectorAll('header button, button')).filter(b => {
        const r = b.getBoundingClientRect();
        return r.top >= 0 && r.top < 72 && r.left >= 0 && r.left < 72 && r.width > 20 && r.height > 20;
      });
      if (candidates[0]) { candidates[0].click(); return true; }
      return false;
    })()`);
    console.log(`  opened mobile roster drawer: ${openedDrawer}`);
    await sleep(650);
    const mRoster = await cdp.send('Page.captureScreenshot', { format: 'png' });
    pngBufferToWebp(Buffer.from(mRoster.data, 'base64'), path.join(outDir, 'mobile-workspace.webp'), 780, 88);
    console.log(`  saved ${locale}/mobile-workspace.webp`);

    // Render localized light + dark banners embedding this locale's real captures
    renderHtmlToPng(
      buildBannerHtml('light', locale, spec.banner, path.join(outDir, 'desktop-chat.webp'), path.join(outDir, 'mobile-chat.webp')),
      path.join(outDir, 'banner-light.png'),
      1600,
      480,
    );
    renderHtmlToPng(
      buildBannerHtml('dark', locale, spec.banner, path.join(outDir, 'desktop-chat.webp'), path.join(outDir, 'mobile-chat.webp')),
      path.join(outDir, 'banner-dark.png'),
      1600,
      480,
    );
    console.log(`  saved ${locale}/banner-light.png & banner-dark.png`);
  } finally {
    if (cdp) await cdp.close();
    if (chromeProc) chromeProc.kill('SIGTERM');
    hostProc.kill('SIGTERM');
    await sleep(400);
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(profileDir, { recursive: true, force: true });
  }
}

async function main() {
  if (!fs.existsSync(HOST_CLI)) {
    throw new Error(`Missing ${HOST_CLI}; build @rokbot/host first.`);
  }
  if (!fs.existsSync(path.join(WEB_DIST, 'index.html'))) {
    throw new Error(`Missing ${WEB_DIST}/index.html; build @rokbot/web-ui first.`);
  }
  const requested = process.argv.slice(2).filter((a) => !a.startsWith('-'));
  const locales = requested.length > 0 ? requested : ['en', 'zh-CN', 'zh-TW', 'ja', 'ko'];
  for (let i = 0; i < locales.length; i++) {
    const loc = locales[i];
    if (!LOCALE_CONTENT[loc]) throw new Error(`Unsupported locale: ${loc}`);
    await captureLocale(loc, i);
  }
  if (fs.existsSync(path.join(OUT_ROOT, 'en/banner-light.png'))) {
    fs.copyFileSync(path.join(OUT_ROOT, 'en/banner-light.png'), path.join(REPO, 'docs/assets/banner-light.png'));
    fs.copyFileSync(path.join(OUT_ROOT, 'en/banner-dark.png'), path.join(REPO, 'docs/assets/banner-dark.png'));
    renderOgImage();
    renderSocialPreview();
  }
  const webpNames = [
    'desktop-chat.webp',
    'mobile-chat.webp',
    'mobile-workspace.webp',
    'canvas-share.webp',
    'usage-analytics.webp',
    'plugins-marketplace.webp',
  ];
  for (const [srcLocale, siteSub] of [['zh-CN', 'zh'], ['en', 'en']]) {
    const srcDir = path.join(OUT_ROOT, srcLocale);
    const dstDir = path.join(REPO, 'site/img', siteSub);
    if (!fs.existsSync(srcDir)) continue;
    fs.mkdirSync(dstDir, { recursive: true });
    for (const name of webpNames) {
      const s = path.join(srcDir, name);
      if (fs.existsSync(s)) fs.copyFileSync(s, path.join(dstDir, name));
    }
    console.log(`Synced ${srcLocale} webp screenshots -> site/img/${siteSub}/`);
  }
  console.log('\nAll localized screenshots and banners captured successfully.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
