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
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-AGPL--3.0--or--later%20%2B%20No%20Claude-111111?style=flat-square" alt="License" /></a>
    <a href="LICENSE#no-claude-exclusion-rider"><img src="https://img.shields.io/badge/Rider-No%20Claude-DC2626?style=flat-square" alt="No Claude Rider" /></a>
    <img src="https://img.shields.io/badge/Node-%3E%3D24.22.1-339933?style=flat-square" alt="Node.js" />
    <img src="https://img.shields.io/badge/pnpm-%3E%3D12.16.1-F69220?style=flat-square" alt="pnpm" />
    <img src="https://img.shields.io/badge/Platforms-Web%20%7C%20macOS%20%7C%20Windows%20%7C%20Linux%20%7C%20iOS%20%7C%20Android-0A84FF?style=flat-square" alt="Platforms" />
    <img src="https://img.shields.io/badge/Updates-RBDELTA1%20OTA-6366F1?style=flat-square" alt="Delta OTA" />
  </p>
</div>

<h3 align="center">내 서버에서 상시 일하는 AI 팀을 주머니 속에 — 실제 컴퓨터, 플래그십 UX, 6개 네이티브 앱.</h3>

**RokBot**은 단순한 채팅 래퍼가 아니라 처음부터 자체 개발한 셀프 호스팅 **멀티 Bot AI 운영체제**입니다. 각 Bot에 고유한 역할, 영구 Markdown 메모리, 전용 모델 라우팅(**API 키 + OAuth 무중단 핫 리로드 + 최대 12단계 폴백**), 선택형 샌드박스 Linux 컴퓨터를 부여하고 **Web, macOS, Windows, Linux, 네이티브 iOS(SwiftUI), 네이티브 Android(Jetpack Compose)**에서 **Grok Bot 수준의 완성도**로 실시간 음성, 화면 제어, 승인 워크플로우까지 경험하세요.

> **지금 바로 체험하는 3가지 방법**
> - 🌐 **설치 없는 라이브 웹 데모**: [rokbot.cosfoc.com](https://rokbot.cosfoc.com)에서 실제 `@rokbot/web-ui` 체험
> - ⚡ **클론 없는 풀스크린 TUI**: `npx rokbot` (제로 의존성 — 설치·모델·Bot·Box 모드·Tailcat 대화형 관리)
> - 🐳 **Docker Compose 원커맨드**: `cd box && docker compose up -d --build` (Host + Linux 데스크톱 샌드박스)

---

## 제품 소개 영상

<div align="center">
  <a href="docs/assets/rokbot-intro.mp4">
    <img src="docs/assets/intro-poster.png" alt="RokBot 1080p 제품 소개 영상 보기 (1:42 · 내레이션, SFX & BGM)" width="90%" />
  </a>
  <p><sub>썸네일을 클릭해 <strong>1080p HD 9막 런칭 필름</strong>(1:42 · 자연스러운 내레이션, 커스텀 SFX &amp; BGM · 인터랙티브 Canvas, 그룹 채팅, <code>boxd</code> 클라우드 PC &amp; 승인, 통화 기록 및 라우팅 전환, 사용량 통계, 컨텍스트 분석, 능동 케어, 플러그인 워크벤치)을 재생하세요 — <a href="docs/assets/rokbot-intro.mp4">English (rokbot-intro.mp4)</a> · <a href="docs/assets/rokbot-intro-zh.mp4">중국어 키노트판 (rokbot-intro-zh.mp4, 2:16 · 음성·BGM·SFX·자막)</a></sub></p>
</div>

## 라이브 제품 데모

| 데스크톱 워크스페이스 | 모바일 네이티브 경험 |
| :---: | :---: |
| <img src="docs/assets/demo.webp" alt="RokBot 데스크톱 데모: 멀티 Bot, 인터랙티브 폼 카드, 코드 하이라이팅, OAuth 라우팅, 플러그인 마켓" width="540" /> | <img src="docs/assets/demo-mobile.webp" alt="RokBot 네이티브 Android 앱 실제 녹화 (Jetpack Compose): Bot 목록, Nova 채팅 및 Canvas 미리보기 카드, Bot 상세, 사용량 차트, Atlas 코드 채팅" width="215" /> |

*실제 환경 녹화: 역할별 Bot(`Nova`, `Atlas`, `Pixel`, `Scout`) 전환, 인터랙티브 배포 폼 카드, 구문 강조 코드 블록, API/OAuth 실시간 모델 라우팅 및 통합 플러그인 마켓플레이스.*

---

## RokBot이 특별한 이유

- **🤖 자율 협업 멀티 Bot 팀 & 영구 메모리**: 유기적 아바타, 사람이 읽을 수 있는 **Markdown 메모리(`profile.md` + `log/*.md`)**, `@mention` 위임 그룹룸, 서브 에이전트, 예약 루틴, 능동 체크인, **무손실 컨텍스트 압축 및 창 점유 분석**.
- **🖥️ 손과 눈을 가진 샌드박스 클라우드 PC (`boxd`)**: 격리된 Debian Linux 데스크톱 컨테이너(Xvfb + Openbox + TigerVNC/noVNC, Chromium + Playwright MCP + CDP, Node.js, Python 3, CJK 폰트), 최대 **8개 동시 Fork 데스크톱**, 모든 기기에서 터치 친화적 **noVNC 실시간 제어** 및 승인 카드·금고·자동 심사.
- **📄 프로세스 내 VMPrint 벡터 PDF & Oasis 제로 스크린샷 브라우저**: 내장 Apache-2.0 **VMPrint** 엔진(`render_pdf`)으로 Markdown·Canvas·구조화 JSON을 출판급 다국어 벡터 PDF로 즉시 컴파일해 채팅에 전송하며 **No-Box 모드에서도 기본 작동**합니다. 선택형 **Oasis**(`ROKBOT_OASIS_URL` / `ROKBOT_OASIS_LOCAL=1`)를 켜면 **L1 제로 스크린샷 공간 브라우저**(리비전 잠금 `@eN` 핸들 기반 `oasis_browse` / `oasis_act`, 비전 토큰 0) 및 웹/HTML 벡터 PDF·PNG 렌더링을 지원하며 `WebSearch / WebFetch` → **Oasis (L1)** → 클라우드 Chromium (L2) → 데스크톱 GUI (L3) 순으로 자동 전환됩니다.
- **🔀 모든 모델 × OAuth 핫 리로드 × 최대 12단계 폴백**: API 키와 **OAuth 직접 로그인**(OpenAI, Claude, Gemini, GitHub Copilot, Qwen, 커스텀 엔드포인트) 혼용. **Host 재시작 없이** Bot별 모델 즉시 전환 및 토큰·비용 분석.
- **📱 6개 플랫폼 진짜 네이티브 완성도**: **Web**(React 19 + Vite), **Desktop**(Electron), **iOS(SwiftUI)**, **Android(Jetpack Compose)**가 단일 프로토콜과 디자인 토큰 공유. **38개 언어**, 햅틱, 제스처, 미디어 라이트박스, Cloudflare R2 CDN **`RBDELTA1` 증분 OTA** 지원.
- **🎙️ 실시간 음성·라이브 Canvas·코딩 워크벤치**: 저지연 VAD 통화, 스트리밍 받아쓰기, 인라인 전사·연속 재생, 공유 링크 지원 **HTML/JS Canvas**, **Coding Workbench**(Codex / Claude Code + Git diff).
- **🧩 핫플러그 플러그인 플랫폼 v2 & `agy-remote` 심층 채팅 연동**: 서드파티 HTTPS 레지스트리, 무중단 핫 리로드 및 semver 업그레이드, **내장 플러그인 핫 오버라이드(원클릭 복원)**, 활성화 상태별 시스템 프롬프트 동적 주입, 범용 `/plugins/<id>/*` HTTP/WS 프록시, **대상 Bot을 자동 호출하는 크로스 플러그인 이벤트 트리거**, `fs.watch` 핫 리로드 기반 **Desktop Plugin SDK v2**를 지원합니다. 대표 플러그인 **`agy-remote` v1.2**는 LAN/Tailcat으로 로컬 Antigravity Desktop을 자동 탐색해 채팅 안에서 Connect RPC로 프로젝트·대화 조회, 작업 시작/계속/취소, 승인 응답을 수행하고 완료·대기 시 지정 Bot을 자동 호출합니다.
- **🔐 내장 Tailcat P2P + `npx rokbot` 풀스크린 TUI**: 포트 포워딩 없는 QR 페어링 암호화 원격 접속과 제로 의존성 터미널 UI.

---

## 핵심 특장점

### VMPrint 벡터 PDF & Oasis 제로 스크린샷 브라우저

| 기능 | 활성화 | 자동 트리거 시나리오 |
| :--- | :--- | :--- |
| **VMPrint** (`render_pdf`) | **기본 활성** (`No-Box` 모드 지원) | 공식/다중 페이지 PDF(보고서·계약서·이력서·논문), 구조화 JSON 레이아웃, Canvas → PDF 내보내기 후 채팅으로 즉시 전송 |
| **Oasis** (`oasis_*`) | `ROKBOT_OASIS_URL` 또는 `ROKBOT_OASIS_LOCAL=1` | L1 제로 스크린샷 탐색·폼 입력·클릭·구조화 추출(`@eN` SDL 핸들, 비전 토큰 0), 웹 / HTML / Canvas 벡터 PDF 및 PNG 렌더링 |
| **자동 라우팅** | 내장 정책 | `WebSearch / WebFetch` → **Oasis (L1)** → 클라우드 Chromium `box_browser_*` (**L2**, 복잡한 SPA·인증 디버깅) → 데스크톱 GUI (**L3**, OS 다이얼로그) |

### 핫플러그 플러그인 플랫폼 v2 & `agy-remote` v1.2

- **완전한 핫플러그 수명주기**: 서드파티 HTTPS 레지스트리, 핫 리로드, semver 업그레이드, **내장 플러그인 핫 오버라이드(원클릭 복원)**, `promptInstructions` 동적 주입, 범용 `/plugins/<id>/*` HTTP/WS 프록시, `fs.watch` 지원 **Desktop Plugin SDK v2**.
- **크로스 플러그인 이벤트 트리거**: 모든 플러그인 이벤트 구독(`*` 와일드카드, 쿨다운 중복 제거, 원샷, 멀티테넌트 격리)으로 알림 전송 또는 **지정 Bot 자동 호출**.
- **`agy-remote` v1.2 심층 제어**: LAN / Tailcat으로 로컬 Antigravity Desktop을 연결하고 16개 채팅 도구(`projects`, `conversations`, `read_conversation`, `start_task`, `send_message`, `cancel_task`, `respond_interaction`, `update_conversation`, `watch`, `triggers` 등)로 직접 제어하며 `task_done` / `waiting_for_user` 시 Bot 알림을 자동 실행합니다.

---

## 배포 방식 비교: 리소스 사용량 & 기능

제어면(`@rokbot/host`)과 실행면(`box`)이 완전히 분리되어 **4가지 유연한 배포 모드**를 제공합니다. **모든 핵심 AI 기능(멀티 Bot, 메모리, OAuth, 음성, Canvas, 프로세스 내 VMPrint 벡터 PDF, 핫플러그 플러그인 & Bot 호출 트리거, 승인, 데스크톱 로컬 도구)은 모든 모드에서 100% 작동합니다.**

| 모드 | `ROKBOT_BOX_MODE` | 구성 | 최소 사양 | 권장 사양 | Shell / FS | GUI / 브라우저 / noVNC | 격리 수준 | 추천 용도 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **컨테이너 Box** (기본 권장) | `local` | Docker Compose로 `host` + 격리 `boxd` 컨테이너 실행 | **2 vCPU / 4 GB RAM**<br/>약 6–10 GB 디스크 | **4 vCPU / 8 GB RAM**<br/>20 GB+ 디스크 | 완전 격리 Linux Shell & 작업공간 | Linux GUI + Chromium/Playwright CDP + noVNC + 최대 8 Fork | **강함** (컨테이너 격리) | 대부분의 개인 셀프 호스팅 및 팀 운영 환경 |
| **호스트 머신** | `host` | Docker 없이 `HostLocalBoxClient`로 배포 머신에서 직접 실행 | **1 vCPU / 512 MB–1 GB RAM**<br/>약 300–500 MB 디스크 | **2 vCPU / 2 GB+ RAM** | 호스트 도구(Git/Node/Python/Xcode/GPU) 직접 접근 | 선택: GUI 세션 & `hostGuiEnabled` 필요, noVNC는 외부 `hostVncUrl` | 프로세스 제한 (비컨테이너) | Mac mini / 여분 노트북 / Docker 없는 로컬 개발 협업 |
| **원격 Box 풀** | `remote` | 경량 VPS/NAS Host가 LAN/HTTPS/Tailcat으로 다수 원격 `boxd` 연결 | Host: **1C / 512 MB–1 GB**<br/>Box당: **2C / 4 GB** | Host: **1C / 1 GB**<br/>Box당: **4C / 8 GB+** | 컨테이너 Box와 100% 동일 (다중 Box) | 컨테이너 Box와 100% 동일 (GUI/CDP/noVNC/Fork) | **강함** (머신 분리) | 저가 VPS Host + 고성능 홈서버, 또는 **멀티테넌트 격리** |
| **No-Box** | `none` | `@rokbot/host`만 실행하고 서버측 클라우드 PC 비활성화 | **1 vCPU / 512 MB RAM**<br/>약 300 MB 디스크 | **1 vCPU / 1 GB RAM** | 서버측 Shell/FS 비활성화 (`E_NO_BOX`) | 서버측 브라우저 / noVNC 비활성화 | 최고 (서버 명령 실행 없음) | 1C512M–1G 초저사양 VPS, 채팅/음성/Canvas 위주, 보안 제한 환경 |

> **참고**
> - **메모리 기준**: `none` **~100–200 MB**, `host` **~120–250 MB**, `local` 유휴 시 **~550–900 MB** (Chromium/Playwright 피크 **~1.5–3 GB**, `shm_size: 1gb`). 기본 쿼터 프리셋은 `standard: 2C4G` / `high: 4C8G`.
> - **호스트 모드 보안**: 작업공간 허용 목록(`hostWorkspaceDir` + `hostAllowedRoots`), 민감 환경변수 제거, 시스템 경로 차단 기본 적용. `hostFullFs` / `hostGuiEnabled`는 명시적 opt-in.
> - **Bot·사용자별 혼용 가능**: `/admin/` 또는 `rokbot` TUI에서 재설치 없이 즉시 전환 가능.

---

## 제품 비교

공개 문서 및 제품 정보를 기반으로 정리한 객관적 비교입니다(2026년 12월 기준):

| 항목 | **RokBot** | **Grok Bot** | **Rakazo** | **OpenBot** *(CopilotKit)* | **OpenClaw** |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **호스팅 & 데이터 통제** | 셀프 호스팅 (**4가지 모드**) | 클라우드 SaaS 전용 | 셀프 호스팅 / Cloud | 로컬 / Docker / K8s / Cloud | 셀프 호스팅 |
| **멀티 Bot & 메모리** | 지원 — 역할·룸·Markdown 메모리 | 지원 — 병렬 Bot·위임 | 지원 — 템플릿·공유 학습 | 지원 — 팀·채널 | 세션·Markdown |
| **샌드박스 컴퓨터** | 지원 — `boxd` + GUI + **noVNC** + **8 Fork** | 지원 — 영구 클라우드 VM | 지원 — Docker / E2B / Daytona | 지원 — 브라우저·Shell | 호스트 / 컨테이너 Shell |
| **UX 완성도** | **Grok Bot 수준의 정교한 UX** | 소비자용 레퍼런스 UX | 개발자 도구 지향 | 엔터프라이즈 지향 | CLI / 채팅 앱 기본 |
| **모바일 완성도** | **성숙한 네이티브 SwiftUI & Compose** | 완성도 높은 네이티브 | 아직 투박함 | 아직 투박함 | 서드파티 채팅 의존 |
| **네이티브 앱** | Web, macOS, Win, Linux, **iOS & Android** | Web, 데스크톱, 모바일, Slack/Teams/X | Web, 데스크톱, iOS & Android | Web, 데스크톱, iOS & Android | 채팅 앱 + Web/CLI |
| **실시간 음성** | 지원 — 통화 + 인라인 전사·연속 재생 | 지원 — 네이티브 음성 | 지원 — 교체 가능 TTS/STT | 멀티모달 음성 | 채팅 / 플러그인 |
| **모델 유연성 & OAuth** | API 키 + **OAuth 핫 리로드 + 최대 12 폴백** | 폐쇄형 (xAI 전용) | BYOM (API 키 + Ollama / LM Studio) | BYOM + 구독 연동 + AG-UI | BYOM (API 키 + Ollama) |
| **인터랙티브 Canvas** | 지원 — HTML/JS Canvas + 공유 링크 | 제한적 | Artifacts / 루틴 | 지원 — Generative UI | 텍스트 / 첨부 위주 |
| **벡터 PDF & 제로 스샷 브라우저** | **지원 — 프로세스 내 VMPrint(No-Box 지원) + 선택형 Oasis L1(`@eN` SDL → L2 Chromium)** | 클라우드 내보내기 / 비전 브라우저 | Markdown 내보내기 / 브라우저 | 기본 브라우저 / 첨부 | 외부 스크립트 / 스킬 |
| **내장 NAT 통과** | **지원 — Tailcat + QR 페어링** | 해당 없음 (클라우드) | 사용자 설정 / Cloud | 사용자 설정 / Cloud | 사용자 설정 / VPS |
| **핫플러그 플러그인 & 트리거** | **플러그인 플랫폼 v2 — 핫 리로드·내장 오버라이드·Bot 자동 호출·UI 슬롯 & `agy-remote` RPC** | 비공개 통합 | MCP·커넥터 | MCP·Composio·AG-UI | 20+ 채널·스킬 |
| **증분 OTA 업데이트** | **지원 — `RBDELTA1` + Cloudflare CDN** | 벤더 관리 | 일반 릴리스 | 일반 릴리스 | 수동 / 이미지 풀 |
| **요금제** | 셀프 호스팅 무료 (AGPLv3) / 상업 라이선스 | 유료 구독 | 셀프 호스팅 무료 / Cloud `$15–$199+/월` | 코어 무료 / Cloud `~$5/월~` + Enterprise | 셀프 호스팅 무료 (API/VPS 실비) |
| **라이선스** | `AGPL-3.0-or-later + No Claude` (상업 라이선스 별도) | 독점 | Apache-2.0 | MIT (코어 템플릿) | 오픈 소스 |

---

## 스크린샷

| 데스크톱 워크스페이스 | 모바일 채팅 | 모바일 Bot 목록 |
| :---: | :---: | :---: |
| <img src="docs/assets/screenshots/ko/desktop-chat.webp" width="380" alt="데스크톱 워크스페이스 (한국어)" /> | <img src="docs/assets/screenshots/ko/mobile-chat.webp" width="175" alt="모바일 채팅 (한국어)" /> | <img src="docs/assets/screenshots/ko/mobile-workspace.webp" width="175" alt="모바일 Bot 목록 (한국어)" /> |

| 인터랙티브 Canvas | 토큰 사용량 분석 | 플러그인 마켓플레이스 |
| :---: | :---: | :---: |
| <img src="docs/assets/screenshots/ko/canvas-share.webp" width="260" alt="인터랙티브 Canvas (한국어)" /> | <img src="docs/assets/screenshots/ko/usage-analytics.webp" width="260" alt="토큰 사용량 분석 (한국어)" /> | <img src="docs/assets/screenshots/ko/plugins-marketplace.webp" width="260" alt="플러그인 마켓플레이스 (한국어)" /> |

---

## 아키텍처

```mermaid
flowchart LR
  subgraph Clients["네이티브 클라이언트"]
    Web["Web UI (React 19)"]
    Desktop["Desktop (Electron)"]
    Android["Android (Compose)"]
    iOS["iOS (SwiftUI)"]
  end

  subgraph Core["셀프 호스팅 제어면"]
    Host["@rokbot/host<br/>(HTTP / SSE / WS / SQLite)"]
  end

  subgraph Exec["유연한 실행 백엔드 (Bot별 혼용 가능)"]
    LocalBox["local: 컨테이너 boxd<br/>(GUI / CDP / noVNC / 8 Fork)"]
    HostMode["host: 호스트 직실행<br/>(Docker 없음 / 허용 목록)"]
    RemoteBox["remote: 원격 Box 풀<br/>(분리 / 멀티테넌트)"]
    NoBox["none: No-Box<br/>(초경량 / AI 코어)"]
  end

  CDN["Cloudflare R2 + CDN<br/>(RBDELTA1 증분 업데이트)"]

  Web & Desktop & Android & iOS <-->|"REST / SSE / WebSocket / Tailcat"| Host
  Host <-->|"rokbot-box/v1"| LocalBox
  Host <-->|"HostLocalBoxClient"| HostMode
  Host <-->|"HTTPS / Tailcat"| RemoteBox
  Host -.->|"클라우드 실행 비활성"| NoBox
  Desktop & Android & iOS -.->|"업데이트 확인 / 차분 패치"| CDN
```

---

## 빠른 시작

> **설치 파일 및 다운로드**
> - **공식 웹사이트 & 라이브 데모**: [https://rokbot.cosfoc.com](https://rokbot.cosfoc.com)
> - **전 플랫폼 전체 설치 파일 (GitHub Releases)**: [https://github.com/hongfaqiu/rokbot/releases/latest](https://github.com/hongfaqiu/rokbot/releases/latest)
> - **Cloudflare R2 CDN & 증분 OTA 허브**: [https://updates.rokbot.cosfoc.com/](https://updates.rokbot.cosfoc.com/)

### 방법 1: 클론 없는 `npx rokbot` 풀스크린 TUI

```bash
npx rokbot

# 모드 지정 원커맨드 시작:
npx rokbot init --mode native --box-mode host --start    # 호스트 모드 (Docker 없음)
npx rokbot init --mode native --box-mode none --start    # 초경량 No-Box (1C512M–1G)
npx rokbot init --mode docker --box-mode local --start   # Docker 풀 기능 Box
```

### 방법 2: Docker Compose 원커맨드 실행 (Host + Box)

```bash
cd box
docker compose up -d --build
```

기본 엔드포인트:
- **Host Web UI & API**: `http://127.0.0.1:18990` (워크스페이스 `/web/`, 관리자 `/admin/`)
- **Box Exec / Window**: `127.0.0.1:13370` / `127.0.0.1:13390`
- **Box noVNC**: `127.0.0.1:16080` / `127.0.0.1:16081`

자세한 배포 및 클라이언트 빌드 가이드는 [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)와 [docs/CLIENTS.md](docs/CLIENTS.md)를 참고하세요.

---

## 문서

- [아키텍처 개요](docs/ARCHITECTURE.md)
- [배포 및 운영 가이드 (4가지 모드 상세)](docs/DEPLOYMENT.md)
- [클라이언트 빌드 및 서명](docs/CLIENTS.md)
- [플러그인 개발 가이드](docs/PLUGINS.md)
- [API 규약](spec/API_CONTRACT.md) · [UX 명세](spec/UX_SPEC.md)
- [보안 정책](SECURITY.md) · [기여 가이드](CONTRIBUTING.md)

---

## 라이선스

Copyright © 2026 RokBot contributors.

본 프로젝트는 **[GNU AGPL-3.0-or-later + No Claude Exclusion Rider](LICENSE)**(`LicenseRef-AGPL-3.0-or-later-NoClaude`, [GNU AGPLv3](https://www.gnu.org/licenses/agpl-3.0.en.html))으로 배포됩니다. 개인·팀·사내 셀프 호스팅 및 수정·공유가 무료이며, 수정본을 배포하거나 네트워크 서비스로 제공할 때는 No Claude Exclusion Rider를 포함한 동일 조건으로 소스코드를 공개해야 합니다. AGPL 카피레프트 의무가 없는 별도 상업 라이선스(비공개 통합, 화이트라벨 배포 등)는 저장소 페이지에서 문의해 주세요.

> **브랜치 안내:** 현재 `main` 브랜치 코드는 100% 자체 개발되었으며 위 라이선스가 적용됩니다. 보관된 `legacy-main` 브랜치는 기존 이력 라이선스를 유지합니다.
