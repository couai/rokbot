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

`@rokbot/host` 내장 재현 가능 벤치마크(`pnpm bench:host`, `pnpm bench:competitor`) 실측 결과입니다:

### Host 엔지니어링 & KV 캐시 (`bench:host`, 61개 결정론적 케이스)

| 지표 | 결과 | 요약 |
| :--- | :---: | :--- |
| **종합 점수 & 통과율** | **`89.41 / 100`** · **`61 / 61`** | `100.0%` 통과 · 5대 영역 전체 **`P0 = 0, P1 = 0`** |
| **턴 간 KV 연속성** | **`97.3%` `warmAppendRatio`** | `214/220` 웜 어펜드 · **평균 KV 적중률 `95.4%`** (100K+ `100.0%`, 100K 절벽 `99.4%`) |
| **TTFT & Host 오버헤드** | **`54 ms` P50 TTFT** · **`7 ms` P50 오버헤드** | `P95 TTFT = 519 ms` · `P95 Host 오버헤드 = 21 ms` · 16턴 기울기 `0.00 ms/turn` |
| **5대 영역 점수** | 완료 `89.34` · 응답 `89.94` · KV `85.51` | 제품 완성도 `93.76` (`8/8`) · 안정성/보안 `89.54` (`19/19`) |

### 5종 에이전트 동등 조건 비교 (`bench:competitor`, `full11`, `PARITY=MATCH`)

동일 모델·동일 엔드포인트(`codex/gpt-6.3-astra`, `--rokbot-single-host`, `Repo=OK`, `Canary=OK`) 기준 11개 시나리오 비교:

| Runner | API 포맷 | 통과 | 총 소요 시간 | 첫 응답 / TTFT | 입력 토큰 | KV 적중률 | 비캐시 입력 | 출력 | 보고 비용 | 중복 |
| :--- | :---: | :---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: |
| **RokBot** | `openai` | **11/11** | **207.7s** *(10/11 최단)* | 4.45s / 7.85s *(**4.65s** #592후)* | **369,039** | 89.61% *(**92.06%** #592후)* | 38,336 | **3,912** | — | **0** |
| **Codex CLI** | `openai` | 11/11 | 290.9s | 1.69s / 6.83s | 753,980 | 79.16% | 157,094 | 4,559 | — | 0 |
| **Claude Code** | `anthropic` | 11/11 | 313.2s | 4.09s / 4.10s | 421,894 | **94.92%** | **21,453** | 8,153 | $0.438 | 0 |
| **OpenCode** | `openai` | 11/11 | 535.7s | 6.59s / 6.65s | 547,858 | 80.96% | 104,338 | 5,654 | — | 2 |
| **Oh My Pi (`omp`)** | `openai` | 7/11 *(4 TO)* | 1,273.9s | 13.50s / 13.86s | 916,232 | 83.19% | 154,048 | 8,284 | $1.869 | 0 |

- **#592 도구 호출 전 텍스트 즉시 플러시 (`codex/gpt-6.3-astra`, `full11`)**: RokBot은 **`11/11`** 통과를 유지하면서 TTFT를 **40.7% 단축**(`7,847 ms → 4,653 ms`)하고 KV 적중률을 **`92.06%`**로 높였습니다.
- **통일 기준 비용 비교 (`auto/deepseek-v4.1-flash`, `full11`, `PARITY=MATCH`)**: 5종 모두 `11/11` 통과; RokBot이 최저 TTFT(**`7,693 ms`** vs `8,227–40,938 ms`) 및 기준 비용 **`$0.0437` (`$0.00398/pass`)** 기록 (Codex `$0.0598`, OpenCode `$0.0478`, Claude `$0.0444`, `omp` `$0.0236`).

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
