<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/ko/banner-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/screenshots/ko/banner-light.png" />
    <img src="docs/assets/screenshots/ko/banner-light.png" alt="RokBot — 프라이빗 멀티 Bot AI 워크스페이스" width="100%" />
  </picture>

  <p>
    <a href="README.md">English</a> ·
    <a href="README.zh-CN.md">简体中文</a> ·
    <a href="README.zh-TW.md">繁體中文</a> ·
    <a href="README.ja.md">日本語</a> ·
    <strong>한국어</strong>
  </p>

  <p>
    <a href="https://rokbot.cosfoc.com"><img src="https://img.shields.io/badge/Website-rokbot.cosfoc.com-0A84FF?style=flat-square" alt="공식 웹사이트" /></a>
    <a href="https://github.com/hongfaqiu/rokbot/releases/latest"><img src="https://img.shields.io/badge/Releases-전체%20설치%20파일-111111?style=flat-square" alt="GitHub Releases" /></a>
    <a href="https://testflight.apple.com/join/fkxkCeAz"><img src="https://img.shields.io/badge/TestFlight-iOS%20공개%20베타-0A84FF?style=flat-square" alt="iOS TestFlight" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-AGPL--3.0--or--later%20%2B%20No%20Claude-111111?style=flat-square" alt="License" /></a>
    <a href="LICENSE#no-claude-exclusion-rider"><img src="https://img.shields.io/badge/Rider-No%20Claude-DC2626?style=flat-square" alt="No Claude Rider" /></a>
    <img src="https://img.shields.io/badge/Platforms-Web%20%7C%20macOS%20%7C%20Windows%20%7C%20Linux%20%7C%20iOS%20%7C%20Android-0A84FF?style=flat-square" alt="Platforms" />
  </p>
</div>

<h3 align="center">내 서버에서 상시 일하는 AI 팀을 주머니 속에 — 실제 컴퓨터, 플래그십 UX, 6개 네이티브 앱.</h3>

**RokBot**은 단순한 채팅 래퍼가 아니라 처음부터 자체 개발한 셀프 호스팅 **멀티 Bot AI 운영체제**입니다. 각 Bot에 고유한 역할, 영구 Markdown 메모리, 전용 모델 라우팅(**API 키 + OAuth 무중단 핫 리로드 + 최대 12단계 폴백**), 선택형 샌드박스 Linux 컴퓨터를 부여하고 **Web, macOS, Windows, Linux, 네이티브 iOS(SwiftUI), 네이티브 Android(Jetpack Compose)**에서 **Grok Bot 수준의 완성도**로 실시간 음성, 화면 제어, 승인 워크플로우까지 경험하세요.

> **지금 바로 체험하는 3가지 방법**
> - 🌐 **라이브 웹 데모**: [rokbot.cosfoc.com](https://rokbot.cosfoc.com)에서 설치 없이 바로 체험
> - ⚡ **클론 없는 풀스크린 TUI**: `npx rokbot` (제로 의존성 — 설치·모델·Bot·Box 모드·Tailcat 대화형 관리)
> - 🐳 **Docker Compose 원커맨드**: `cd box && docker compose up -d --build` (Host + Linux 샌드박스)

---

## 제품 데모

<div align="center">
  <table>
    <tr>
      <th align="center" colspan="2">RokBot 0.3 Launch Film (Latest)</th>
    </tr>
    <tr>
      <td align="center" colspan="2">
        <a href="https://rokbot.cosfoc.com/media/rokbot-intro.mp4?v=0.3.0">
          <img src="docs/assets/intro-poster.png" alt="RokBot 0.3 1080p 제품 소개 영상 재생 (1:40)" width="88%" />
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
          <img src="docs/assets/intro-poster-v02.png" alt="RokBot 0.2 1080p 제품 소개 영상 재생 (1:24)" width="100%" />
        </a><br />
        <a href="https://rokbot.cosfoc.com/media/rokbot-intro-v02.mp4?v=0.2.0">English (1:24)</a> · <a href="https://rokbot.cosfoc.com/media/rokbot-intro-v02-zh.mp4?v=0.2.0">中文版 (1:22)</a>
      </td>
      <td align="center" width="50%">
        <a href="https://rokbot.cosfoc.com/media/rokbot-intro-v1.mp4?v=1.0">
          <img src="docs/assets/intro-poster-v1.png" alt="RokBot 0.1 1080p 초판 소개 영상 재생 (1:32)" width="100%" />
        </a><br />
        <a href="https://rokbot.cosfoc.com/media/rokbot-intro-v1.mp4?v=1.0">English (1:32)</a> · <a href="https://rokbot.cosfoc.com/media/rokbot-intro-v1-zh.mp4?v=1.0">中文版 (1:31)</a>
      </td>
    </tr>
  </table>
  <p><strong>▶ 커버를 클릭해 1080p 영상 바로 재생</strong> — <a href="https://rokbot.cosfoc.com/en/#video">공식 사이트에서 3편 모두 보기</a></p>
</div>

| 데스크톱 워크스페이스 | 모바일 네이티브 경험 |
| :---: | :---: |
| <img src="docs/assets/demo.webp" alt="RokBot 데스크톱 데모" width="540" /> | <img src="docs/assets/demo-mobile.webp" alt="RokBot 모바일 데모" width="215" /> |

*실제 환경 녹화: 역할별 Bot(`Nova`, `Atlas`, `Pixel`, `Scout`), 인터랙티브 폼 카드, 코드 하이라이팅, OAuth 모델 라우팅, 플러그인 마켓.*

<details>
<summary>추가 스크린샷 (데스크톱 · 모바일 · Canvas · 분석 · 플러그인)</summary>

| 데스크톱 워크스페이스 | 모바일 채팅 | 모바일 Bot 목록 |
| :---: | :---: | :---: |
| <img src="docs/assets/screenshots/ko/desktop-chat.webp" width="380" alt="데스크톱 워크스페이스 (한국어)" /> | <img src="docs/assets/screenshots/ko/mobile-chat.webp" width="175" alt="모바일 채팅 (한국어)" /> | <img src="docs/assets/screenshots/ko/mobile-workspace.webp" width="175" alt="모바일 Bot 목록 (한국어)" /> |

| 인터랙티브 Canvas | 토큰 사용량 분석 | 플러그인 마켓플레이스 |
| :---: | :---: | :---: |
| <img src="docs/assets/screenshots/ko/canvas-share.webp" width="260" alt="인터랙티브 Canvas (한국어)" /> | <img src="docs/assets/screenshots/ko/usage-analytics.webp" width="260" alt="토큰 사용량 분석 (한국어)" /> | <img src="docs/assets/screenshots/ko/plugins-marketplace.webp" width="260" alt="플러그인 마켓플레이스 (한국어)" /> |

</details>

---

## RokBot이 특별한 이유

- **📞 능동형 음성 수신 전화 & 끼어들기 음성 인식**: 허용된 Bot이 데스크톱·모바일로 먼저 음성 전화를 겁니다(옵트인). 첫 단어를 놓치지 않는 끼어들기 ASR과 분리된 음성 워커로 무거운 작업 중에도 통화가 끊기지 않으며, 상단 투명 **CallBar**, 통화 중 작업 취소, 자동 재연결, iOS 하드웨어 AEC 및 스트리밍 받아쓰기를 지원합니다.
- **⚡ 논블로킹 백그라운드 워커 & 태스크 캡슐**: 백그라운드 워커(`DispatchWorkerTask` / `spawn_subagent`)가 무거운 도구를 실행하는 동안에도 메인 채팅은 즉시 응답합니다. 약 200ms 4갈래 실행 중 인터럽트 분기(계속/전환/일시정지/답변)와 깜박임 없는 **Task Capsule** 팝오버를 제공합니다.
- **🎓 시연 학습(Teach by Demo) & 화면 기억**: 화면 녹화, 음성 설명, 펜 드로잉·화살표 주석을 동시에 기록해 저장·시범 실행 가능한 스킬 초안으로 변환합니다. 통화 중 화면 기억으로 방금 본 웹 페이지와 수치를 떠올립니다.
- **🧩 스마트 회전 위젯 & 잠금화면 실시간 업데이트**: **iOS WidgetKit** / **Android Glance** 4×2·2×2 회전 홈 화면 위젯을 제공하며, 작업 진행률과 원탭 승인을 **iOS 다이내믹 아일랜드** 및 **Android 실시간 업데이트**에 표시합니다.
- **💻 통합 Coding Workbench & MCP Bridge**: 데스크톱과 모바일 원격에서 라이브 터미널 스트림, Diff 리뷰, ACP 연동을 통합 제어하며, **Unified MCP Bridge** 패널에서 도구를 한 번만 설정해 여러 클라이언트가 공유합니다.
- **🖱️ 백그라운드 비간섭 CUA & PC별 권한**: `trycua cua-driver`(`axPress`)로 마우스 커서를 빼앗지 않고 백그라운드 창을 클릭·입력·제출하며, PC별 개별 권한, `cua_batch` 중지 카드, 투명 승인 카드를 함께 제공합니다.
- **🧠 99% KV 캐시·멀티 스레드 컨텍스트 & Memory v2**: 턴 간 프리픽스 재사용 약 99%, 로컬 TTFT 약 0.3초. 메인/워커 독립 컨텍스트와 범위별 압축, **Memory v2 & 암호화 Vault**, `@mention` 위임 그룹룸, Markdown 메모리(`agents/<id>/memory/profile.md`, SQLite `memory_items` / `agent_memory` 동기화 및 FTS5 검색 지원; 기존 `log/*.md`는 마이그레이션 시에만 병합)를 지원합니다.
- **🎯 Point & Chat·샌드박스 클라우드 PC·공유 브라우저**: 투명 플로팅 Bot(`Option + Space` 영역 선택, `Tab` 전환), `boxd` 격리 Linux(LibreOffice, 스텔스 Chromium, 최대 **8 Fork**, **noVNC**), **공유 브라우저** 로그인 동기화, Instabox **30분 유휴 자동 절전** 지원.
- **📄 Canvas 핀 주석·7단계 루틴 & 멀티테넌트 격리**: 핀/영역/텍스트 주석 피드백, 내장 **VMPrint** 벡터 PDF, 선택형 **Oasis** 탐색, 전 6개 플랫폼 **7단계 시각적 루틴**(Cron 없음), `Cmd/Ctrl+L` 인용, FTS5 검색, 25MB 업로드 제한 해제, 데이터/제어 평면 엄격 격리.
- **🔀 OAuth 2.1 핫 리로드·6개 진짜 네이티브 & 증분 OTA**: API 키와 **OAuth 2.1 DCR**(최대 12단계 폴백 및 실시간 비용 분석), **38개 언어**, 빠른 재연결, Tailcat QR 페어링, 플러그인 플랫폼 v2, Cloudflare R2 **`RBDELTA1` 증분 OTA** 지원.

---

## 4가지 유연한 배포 모드

제어면(`@rokbot/host`)과 실행면(`box`)이 완전히 분리되어 초저사양 1C/512MB VPS부터 다중 머신 풀까지 유연하게 확장됩니다. **모든 핵심 AI 기능은 4가지 모드에서 100% 작동**하며 Bot별로 실시간 혼용할 수 있습니다.

| 모드 (`ROKBOT_BOX_MODE`) | 최소 / 권장 | 실행 기능 | 추천 용도 |
| :--- | :--- | :--- | :--- |
| **컨테이너 Box** (`local`, 기본) | `2C/4G` · 권장 `4C/8G+` | 완전 격리 Linux Shell, GUI, Chromium/Playwright, noVNC, 최대 8 Fork | 대부분의 개인 셀프 호스팅 및 팀 환경 |
| **호스트 머신** (`host`) | `1C/512M–1G` · 권장 `2C/2G+` | 호스트 도구 직접 실행 (Docker 없음, 허용 목록 및 환경변수 제거) | Mac mini / 여분 노트북 / Docker 없는 환경 |
| **원격 Box 풀** (`remote`) | Host `1C/512M` + Box `2C/4G+` | LAN / Tailcat으로 다수 원격 `boxd` / Instabox 연결 (**30분 유휴 자동 절전**) | 저가 VPS + 고성능 홈서버 / 멀티테넌트 |
| **No-Box** (`none`) | `1C/512M` · 권장 `1C/1G` | 서버측 클라우드 실행 비활성화 (페어링된 Desktop 로컬 도구는 사용 가능) | 초저사양 VPS / 채팅·음성·Canvas 위주 |

> **실시간 환경 적응:** 배포 모드를 변경하거나 구버전 Host에서 마이그레이션할 때 Bot 시스템 프롬프트와 도구 세트가 현재 실행 환경에 실시간으로 자동 적응합니다.

메모리 기준, 보안 가드, 환경변수 및 원격 Box 등록은 [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)를 참고하세요.

---

## 제품 비교

공개 문서 및 제품 포지셔닝 기반 객관적 비교 (2026년 12월 기준):

| 항목 | **RokBot** | **Grok Bot** | **Rakazo** | **OpenBot** *(CopilotKit)* | **OpenClaw** |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **호스팅 & 데이터 통제** | 셀프 호스팅 (**4가지 모드**) | 클라우드 SaaS 전용 | 셀프 호스팅 / Cloud | 로컬 / Docker / K8s / Cloud | 셀프 호스팅 |
| **멀티 Bot & 메모리** | 역할·룸·Markdown 메모리 | 병렬 Bot·위임 | 템플릿·공유 학습 | 팀·채널 | 세션·Markdown |
| **샌드박스 컴퓨터** | `boxd` Linux GUI + **noVNC** + **8 Fork** | 영구 클라우드 VM | Docker / E2B / Daytona | 브라우저·Shell | 호스트 / 컨테이너 Shell |
| **네이티브 앱 & UX** | **6개 진 네이티브** · **Grok Bot 수준 UX** · **성숙한 SwiftUI & Compose** | 소비자 레퍼런스 + Slack/Teams/X | 모바일 경험 아직 투박함 | 모바일 경험 아직 투박함 | 서드파티 채팅 의존 + Web/CLI |
| **모델 라우팅 & OAuth** | API 키 + **OAuth 핫 리로드 + 12 폴백** | 폐쇄형 (xAI 전용) | BYOM (API 키 + Ollama) | BYOM + 구독 연동 + AG-UI | BYOM (API 키 + Ollama) |
| **빠른 질문 & 실시간 화면** | **Point & Chat** · **플로팅 Bot** · **화면 공유 CallBar** · **공유 브라우저** | Point & Chat · CallBar | Web / Desktop | Desktop 채팅 | CLI / 외부 앱 |
| **음성·Canvas·벡터 PDF** | 실시간 음성, **Canvas 핀 주석**, **7단계 시각적 루틴**, **VMPrint PDF**, 선택형 **Oasis** | 네이티브 음성, Canvas 주석, 클라우드 내보내기 | 교체 TTS/STT, Artifacts, MD 내보내기 | 멀티모달 음성, GenUI, 기본 브라우저 | 채팅 / 플러그인 / 스크립트 |
| **플러그인 & 트리거** | **플러그인 플랫폼 v2** — 핫 리로드·내장 오버라이드·Bot 자동 호출·`agy-remote` RPC | 비공개 통합 | MCP·커넥터 | MCP·Composio·AG-UI | 20+ 채널·스킬 |
| **원격 접속 & OTA** | **Tailcat + QR 페어링** & **`RBDELTA1` 증분 OTA** (Cloudflare CDN) | 벤더 관리 | 사용자 설정 / 일반 릴리스 | 사용자 설정 / 일반 릴리스 | 사용자 설정 / 수동 업데이트 |
| **요금제 & 라이선스** | 무료 (`AGPL-3.0-or-later + No Claude`) / 상업 별도 | 유료 구독 (독점) | 무료 / Cloud `$15–$199+/월` (Apache-2.0) | 코어 무료 / Cloud `~$5/월~` (MIT) | 무료 (오픈 소스) |

---

## 벤치마크 (Benchmarks)

`@rokbot/host` 내장 재현 가능 벤치마크(`origin/main` `26e53b5e`, `2027-01-01`; `pnpm bench:host`, `pnpm bench:arch`, `pnpm bench:competitor`) 실측 결과입니다:

### 결정론적 Host 프로토콜 & 불변 조건 회귀 게이트 (`bench:host`, 63개 케이스)

> **측정 범위 안내:** `bench:host`는 **결정론적 프로토콜 & 불변 조건 회귀 게이트**입니다. 루프백 모의 TTFT와 추정 KV 적중률은 Host 오버헤드와 프리픽스 연속성을 측정하며, **실제 LLM 품질이나 최종 사용자 체감 지연을 의미하지 않습니다**. 순수 인프로세스 케이스는 인위적인 `60`점 페널티 대신 `null` 지연을 제외합니다.

| 지표 | 결과 | 요약 |
| :--- | :---: | :--- |
| **종합 점수 & 통과율** | **`86.39 / 100`** · **`63 / 63`** | `100.0%` 통과 · 5대 영역 전체 **`P0 = 0, P1 = 0`** |
| **턴 간 KV 연속성** | **`94.5%` `warmAppendRatio`** | `241/255` 웜 어펜드 · **추정 평균 KV 적중률 `95.8%`** (`long-context-100k-cache-cliff` / `maxPromptTokens=24,819`: `93.1`, 후속 적중 `99.5%`, `0/0/0` breaks; `memory-retrieval-quality-recall`: `91.5`, `11` 쌍 도구 호출) |
| **TTFT & Host 오버헤드 (모의 루프백)** | **`50 ms` P50 TTFT** · **`9 ms` / `36 ms` P50/P95** | 결정론적 루프백 모의 환경에서 측정된 Host 오버헤드 |
| **5대 영역 점수** | 완료 `88.71` (`13/13`) · 응답 `80.54` (`10/10`) · KV `83.06` (`13/13`) | 제품 완성도 `93.57` (`8/8`) · 안정성/보안 `89.99` (`19/19`) |
| **아키텍처 & 장기 메모리 (`bench:arch`)** | **`6` / `0` 순환 SCC** | 정적 `6` / 동적 `0` 순환 SCC · 5연결 WAL 경합 `p50=0.0138ms` · 100턴 상주 메모리 `Δ 0.0227 MiB` |

### 5종 에이전트 멀티런 동등 조건 비교 (`bench:competitor`, `full11`, `--runs 3`, `PARITY=MATCH`)

동일 모델(`codex/gpt-6.3-astra`)·동일 게이트웨이·동일 실행 파라미터(`PARITY=MATCH (MIXED_API_FORMATS: anthropic, openai, openai-responses)`, `--runs 3`, `--warmup`, `--schedule interleaved`, `--concurrency 5`, `--timeout-ms 120000`, `2026-12-31`) 기준 11개 시나리오 비교:

> **조건 공개:** RokBot은 `--rokbot-single-host`, 프로덕션 기본값 `streamingReplies: false`, 범위 제한 파일 도구(허용 도구 `10`개, shell 거부; 모든 runner 테스트는 독립 검증기가 실행)로 측정했습니다. 사용자용 `First ms`에서 숨김 `tool-progress` 핑은 제외됩니다. `Post-Init First`는 CLI의 `cliInitMs`를 차감한 값입니다(RokBot은 Host 부팅 시간 제외). `Ref. USD`는 5종 모두에 동일한 예시 Standard API 요율(100만 토큰당: 비캐시 입력 `$8` / 캐시 읽기 `$0.40` / 쓰기 `$10` / 출력 `$40`; OpenCode는 `reasoningTokens`를 출력에 합산; Claude의 누적 resume 비용 차감 후 자체 보고 0.5× 표는 총 `$1.262`)을 균일 적용했습니다. `중복`은 5종 모두 동일 기준으로 반복된 도구 호출을 집계합니다.

| Runner | API 포맷 | 통과 | 통과 중앙값 Wall *(1 sweep p50 / IQR; 합계)* | E2E 첫 응답 / Post-Init / TTFT | 입력 / Sweep *(합계)* | KV 적중 중앙값 *(warm `fkv`)* | 출력 | Ref. USD / Sweep *(합계 · 통과당)* | 중복 |
| :--- | :---: | :---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: |
| **RokBot** | `openai` | **33/33** *(100.0%)* | **11.8s** *(138.6s IQR 5.9s; 424.4s)* | **2.77s** / 2.18s / 4.73s | **304,691** *(924,679)* | 87.66% *(87.09% 합산; 95.55% warm)* | 10,496 | **$0.550** *($1.697 · **$0.0514/pass**)* | **0** |
| **Codex CLI** | `openai-responses` | **33/33** *(100.0%)* | 18.3s *(228.5s IQR 6.4s; 696.8s)* | 4.06s / 3.08s / 4.06s | 771,269 *(2,334,957)* | 80.60% *(80.55% 합산)* | 13,651 | $1.625 *($4.931 · $0.1494/pass)* | **0** |
| **Claude Code** | `anthropic` | 32/33 *(97.0%, 1 실패)* | 25.7s *(260.1s IQR 10.8s; 782.8s)* | 3.28s / 2.81s / **3.28s** | 416,724 *(1,284,530)* | **94.90%** *(89.48% 합산; 94.53% warm)* | 24,598 | $0.704 *($2.524 · $0.0789/pass)* | **0** |
| **OpenCode** | `openai` | 32/33 *(97.0%, 1 실패)* | 52.8s *(584.0s IQR 188.9s; 1,490.9s)* | 7.42s / **1.93s** / 7.42s | 568,339 *(1,672,853)* | 80.61% *(80.88% 합산; 96.51% warm)* | 17,533 | $1.283 *($3.804 · $0.1189/pass)* | 7 |
| **Oh My Pi (`omp`)** | `openai` | 17/33 *(51.5%, 1 실패, 15 TO)* | 27.3s *(746.7s IQR 5.8s; 2,251.0s)* | 8.05s / 7.37s / 8.39s | 860,955 *(2,534,575)* | 83.51% *(82.74% 합산; 96.75% warm)* | 23,640 | $1.742 *($5.284 · $0.3108/pass)* | **0** |

- **핵심 요약:** 균일 `Ref. USD` 기준 RokBot은 Claude보다 **32.8% 저렴**(`$1.697` vs `$2.524`), Codex보다 **65.6% 저렴**, OpenCode보다 **55.4% 저렴**하며 11/11개 시나리오에서 최단 시간, 10/11개 시나리오에서 최소 입력을 기록했습니다. Claude는 채팅 TTFT(`3.28s` vs `4.73s`)와 합산 KV 적중률(`89.48%` vs `87.09%`)에서 앞섰습니다. OpenCode의 CLI 시작 시간이 E2E 첫 응답의 약 `~74%`를 차지했습니다(`7.42s` vs `1.93s` Post-Init).

### 5종 홀드아웃 다국어 스위트 (`bench:competitor`, `realworld`, `--runs 2`, `--seed 2026`, `PARITY=MATCH`)

6개 시드 작업(runner당 12회 시도): 엄격한 TypeScript union 마이그레이션, Python 3 CSV/Decimal 파이프라인(3계층 샌드박스 검증), 5커밋 Git 회귀 bisect, 중국어 이중 언어 사양 체크아웃 수정, 비동기/`AbortSignal` 동시성 디버깅, BOM/절단 JSONL 스택트레이스 트리아지.

| Runner | API 포맷 | 통과 | 통과 중앙값 Wall *(1 sweep)* | 입력 / Sweep | Ref. USD 합계 *(통과당)* | 중복 |
| :--- | :---: | :---: | ---: | ---: | ---: | :---: |
| **RokBot** | `openai` | **10/12** *(83.3%)* | **23.3s** *(142.9s)* | **157,839** | **$1.057** *(**$0.1057/pass**)* | **0** |
| **Claude Code** | `anthropic` | **10/12** *(83.3%)* | 61.2s *(426.8s)* | 400,911 | $1.986 *($0.1986/pass)* | 9 |
| **OpenCode** | `openai` | **10/12** *(83.3%)* | 80.4s *(468.1s)* | 319,936 | $1.917 *($0.1917/pass)* | 2 |
| **Codex CLI** | `openai-responses` | 8/12 *(66.7%)* | 39.4s *(237.6s)* | 425,098 | $2.092 *($0.2615/pass)* | **0** |
| **Oh My Pi (`omp`)** | `openai` | 4/12 *(33.3%, 8 TO)* | 76.7s *(754.7s)* | 515,490 | $2.497 *($0.6242/pass)* | **0** |

- 5종 모두 `rw-noisy-stacktrace-recovery`에서 `0/2`(미관측 스택트레이스 파싱 형식의 `TRIAGE_MISMATCH`)를 기록했습니다. 나머지 5개 다국어 작업에서는 RokBot이 **`10/10`** 통과, 5개 모두 최단 시간·최소 입력, Claude 대비 **46.8% 저렴**(`Ref. USD`)했습니다.
- **DeepSeek 동일 모델 비교 (`auto/deepseek-v4.1-flash`, `full11`, `--runs 3`, `PARITY=MATCH`, `2027-01-01`):** RokBot이 **`33/33`**(`100.0%`)으로 통과율 공동 1위(Claude·Codex·OpenCode도 `33/33`, `omp`는 `32/33`)를 기록했고, E2E First(**`1,111 ms`** vs `1,452–4,899 ms`), 채팅 TTFT(**`3,128 ms`** vs `6,013–26,922 ms`), 최저 총 입력(**`712,104`** vs `853,147–2,232,795`, 비캐시 `58,920`), 최저 균일 `Ref. USD` 비용(**`$0.0635`** / **`$0.00192/pass`** vs `omp` `$0.0716` / `$0.00224/pass`, Claude `$0.0959` / `$0.00291/pass`, OpenCode `$0.1288` / `$0.00390/pass`, Codex `$0.1749` / `$0.00530/pass`) 4개 부문 1위를 차지했으며 풀링 KV 적중률 **`91.73%`**·중복 **`0`**회를 기록했습니다. 통과 중앙값 소요 시간은 Claude(**`7.3s`** vs RokBot `8.5s`, `omp` `9.7s`, Codex `10.2s`, OpenCode `29.5s`), 풀링 KV 적중률은 `omp`(**`95.93%`**)가 1위를 기록했습니다.

---

## 빠른 시작

**다운로드**: [공식 웹사이트 & 라이브 데모](https://rokbot.cosfoc.com) · [GitHub Releases](https://github.com/hongfaqiu/rokbot/releases/latest) · [iOS TestFlight](https://testflight.apple.com/join/fkxkCeAz) · [Cloudflare R2 증분 OTA CDN](https://updates.rokbot.cosfoc.com/)

### 방법 1: 클론 없는 `npx rokbot` TUI (추천)

```bash
npx rokbot                                               # 풀스크린 대화형 TUI
npx rokbot init --mode native --box-mode host --start    # 호스트 모드 (Docker 없음)
npx rokbot init --mode native --box-mode none --start    # 초경량 No-Box (1C/512M–1G)
npx rokbot init --mode docker --box-mode local --start   # Docker 풀 기능 Box
```

### 방법 2: Docker Compose 원커맨드 (Host + Box)

```bash
cd box && docker compose up -d --build
```

기본 Web UI & 관리자 콘솔: `http://127.0.0.1:18990` (`/web/`, `/admin/`).

포트, 환경변수, Tailcat, 원격 Box 설정은 [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md), 소스 빌드 및 서명은 [docs/CLIENTS.md](docs/CLIENTS.md)를 참고하세요.

---

## 문서

- [아키텍처 개요](docs/ARCHITECTURE.md) · [배포 및 운영 가이드 (4가지 모드)](docs/DEPLOYMENT.md) · [구버전 Host 마이그레이션 가이드](docs/MIGRATION.md)
- [클라이언트 빌드 및 서명](docs/CLIENTS.md) · [플러그인 개발 가이드](docs/PLUGINS.md)
- [API 규약](spec/API_CONTRACT.md) · [UX 명세](spec/UX_SPEC.md)
- [보안 정책](SECURITY.md) · [기여 가이드](CONTRIBUTING.md)

---

## 라이선스

Copyright © 2026 RokBot contributors.

**[GNU AGPL-3.0-or-later + No Claude Exclusion Rider](LICENSE)**(`LicenseRef-AGPL-3.0-or-later-NoClaude`, [GNU AGPLv3](https://www.gnu.org/licenses/agpl-3.0.en.html))으로 배포됩니다. 개인·팀·사내 셀프 호스팅 및 수정·공유가 무료이며, 수정본을 배포하거나 네트워크 서비스로 제공할 때는 No Claude Exclusion Rider를 포함한 동일 조건으로 소스코드를 공개해야 합니다. AGPL 카피레프트 의무가 없는 별도 상업 라이선스는 저장소 페이지에서 문의해 주세요.

> **브랜치 안내:** 현재 `main` 브랜치는 100% 자체 개발되었으며 위 라이선스가 적용됩니다. 보관된 `legacy-main` 브랜치는 기존 이력 라이선스를 유지합니다.

---

## 커뮤니티 및 우정 링크

- **RokBot QQ 그룹 (중국어)**: 그룹 번호 **`750656288`** · [참여 링크](https://qun.qq.com/universal-share/share?ac=1&authKey=gORH354lqrMiX3k04g8qfJKAcWpikn%2Bn%2BFC2gFXSgbvjV2QpYHlCqdU%2F%2F7KKCPKi&busi_data=eyJncm91cENvZGUiOiI3NTA2NTYyODgiLCJ0b2tlbiI6IlQrSjYzME85UnM1THFvNDYwUWdqdnRwMUpoNjJiUjJwUkRLcUFzd1dQRlFndWpoNGNyQU9mc2dKb3R1YTZub0kiLCJ1aW4iOiI5NTEwNDI5MDUifQ%3D%3D&data=gfg-oBITsknPF-YGFRgYXqLusdSEzBcz82-x0usZYd87aXQUHN5MlGAuhy5Hknqk59wKpgzCjjygwwZsPLtpQA&svctype=4&tempid=h5_group_info) — 배포·사용 문의 및 피드백을 자유롭게 나누어 보세요
- [**LINUX DO**](https://linux.do) — 개발자 및 오픈소스 기술 커뮤니티
