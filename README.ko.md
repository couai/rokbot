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
  <a href="https://rokbot.cosfoc.com/media/rokbot-intro.mp4?v=0.1.25-studio2">
    <img src="docs/assets/intro-poster.png" alt="RokBot 1080p 제품 소개 영상 재생 (1:32)" width="90%" />
  </a>
  <p><strong>▶ 커버를 클릭해 1080p 영상 바로 재생</strong> — <a href="https://rokbot.cosfoc.com/media/rokbot-intro.mp4?v=0.1.25-studio2">English (1:32)</a> · <a href="https://rokbot.cosfoc.com/media/rokbot-intro-zh.mp4?v=0.1.25-studio2">中文版 (1:31)</a> · <a href="https://rokbot.cosfoc.com/en/#video">공식 사이트에서 보기</a></p>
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

- **🤖 자율 협업 멀티 Bot 팀 & 영구 메모리**: 유기적 아바타, `@mention` 위임 그룹룸, 사람이 읽을 수 있는 Markdown 메모리(`profile.md` + `log/*.md`), 능동 체크인, 무손실 컨텍스트 압축.
- **🖥️ 손과 눈을 가진 샌드박스 클라우드 PC (`boxd`)**: 격리된 Debian Linux 데스크톱에 Chromium/Playwright, 최대 **8개 동시 Fork 데스크톱**, 터치 친화적 **noVNC 실시간 제어**를 탑재했으며 승인 카드·금고 격리·자동 심사로 보호됩니다.
- **📄 프로세스 내 벡터 PDF & 제로 스크린샷 브라우저**: 내장 **VMPrint**로 다국어 벡터 PDF를 즉시 생성하며(**No-Box에서도 기본 작동**), 선택형 **Oasis**로 L1 제로 스크린샷 탐색(비전 토큰 0)과 `Web → Oasis → 클라우드 Chromium → 데스크톱 GUI` 자동 전환을 제공합니다.
- **🔀 모든 모델 × OAuth 핫 리로드 × 12단계 폴백**: API 키와 **OAuth 직접 로그인**(OpenAI, Claude, Gemini, GitHub Copilot, Qwen, 커스텀 엔드포인트)을 혼용하고 **Host 재시작 없이** Bot별로 전환하며 토큰·비용을 분석합니다.
- **📱 6개 플랫폼 진짜 네이티브 완성도**: **Web**, **Electron Desktop**, **네이티브 SwiftUI iOS**, **네이티브 Jetpack Compose Android**가 단일 프로토콜과 디자인 토큰을 공유하며 **38개 언어**, 햅틱, Cloudflare R2 CDN **`RBDELTA1` 증분 OTA**를 지원합니다.
- **🎙️ 실시간 음성·라이브 Canvas·코딩 워크벤치**: 저지연 VAD 통화 및 인라인 전사, 공유 링크 지원 HTML/JS **Canvas**, 내장 **Coding Workbench**(Codex / Claude Code + Git diff).
- **🧩 핫플러그 플러그인 플랫폼 v2 & `agy-remote`**: 서드파티 HTTPS 레지스트리, 핫 리로드, **내장 오버라이드(원클릭 복원)**, **Bot을 자동 호출하는 크로스 플러그인 트리거**를 지원하며 대표 **`agy-remote`**로 로컬 Antigravity Desktop을 채팅에 직접 연결합니다.
- **🔐 내장 Tailcat P2P + `npx rokbot` TUI**: 포트 포워딩 없는 QR 페어링 암호화 원격 접속과 제로 의존성 풀스크린 터미널 관리 UI를 제공합니다.

---

## 4가지 유연한 배포 모드

제어면(`@rokbot/host`)과 실행면(`box`)이 완전히 분리되어 초저사양 1C/512MB VPS부터 다중 머신 풀까지 유연하게 확장됩니다. **모든 핵심 AI 기능은 4가지 모드에서 100% 작동**하며 Bot별로 실시간 혼용할 수 있습니다.

| 모드 (`ROKBOT_BOX_MODE`) | 최소 / 권장 | 실행 기능 | 추천 용도 |
| :--- | :--- | :--- | :--- |
| **컨테이너 Box** (`local`, 기본) | `2C/4G` · 권장 `4C/8G+` | 완전 격리 Linux Shell, GUI, Chromium/Playwright, noVNC, 최대 8 Fork | 대부분의 개인 셀프 호스팅 및 팀 환경 |
| **호스트 머신** (`host`) | `1C/512M–1G` · 권장 `2C/2G+` | 호스트 도구 직접 실행 (Docker 없음, 허용 목록 및 환경변수 제거) | Mac mini / 여분 노트북 / Docker 없는 환경 |
| **원격 Box 풀** (`remote`) | Host `1C/512M` + Box `2C/4G+` | LAN / Tailcat으로 다수 원격 `boxd` 연결 (컨테이너 Box와 동일) | 저가 VPS + 고성능 홈서버 / 멀티테넌트 |
| **No-Box** (`none`) | `1C/512M` · 권장 `1C/1G` | 서버측 클라우드 실행 비활성화 (페어링된 Desktop 로컬 도구는 사용 가능) | 초저사양 VPS / 채팅·음성·Canvas 위주 |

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
| **음성·Canvas·벡터 PDF** | 실시간 음성, Canvas, **프로세스 내 VMPrint PDF**, 선택형 **Oasis** | 네이티브 음성, 제한 Canvas, 클라우드 내보내기 | 교체 TTS/STT, Artifacts, MD 내보내기 | 멀티모달 음성, GenUI, 기본 브라우저 | 채팅 / 플러그인 / 스크립트 |
| **플러그인 & 트리거** | **플러그인 플랫폼 v2** — 핫 리로드·내장 오버라이드·Bot 자동 호출·`agy-remote` RPC | 비공개 통합 | MCP·커넥터 | MCP·Composio·AG-UI | 20+ 채널·스킬 |
| **원격 접속 & OTA** | **Tailcat + QR 페어링** & **`RBDELTA1` 증분 OTA** (Cloudflare CDN) | 벤더 관리 | 사용자 설정 / 일반 릴리스 | 사용자 설정 / 일반 릴리스 | 사용자 설정 / 수동 업데이트 |
| **요금제 & 라이선스** | 무료 (`AGPL-3.0-or-later + No Claude`) / 상업 별도 | 유료 구독 (독점) | 무료 / Cloud `$15–$199+/월` (Apache-2.0) | 코어 무료 / Cloud `~$5/월~` (MIT) | 무료 (오픈 소스) |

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

## 우정 링크

- [**LINUX DO**](https://linux.do) — 개발자 및 오픈소스 기술 커뮤니티
