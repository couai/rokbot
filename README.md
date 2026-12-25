<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/en/banner-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/screenshots/en/banner-light.png" />
    <img src="docs/assets/screenshots/en/banner-light.png" alt="RokBot — Your Private Multi-Bot AI Workspace" width="100%" />
  </picture>

  <p>
    <strong>English</strong> ·
    <a href="README.zh-CN.md">简体中文</a> ·
    <a href="README.zh-TW.md">繁體中文</a> ·
    <a href="README.ja.md">日本語</a> ·
    <a href="README.ko.md">한국어</a>
  </p>

  <p>
    <a href="https://rokbot.cosfoc.com"><img src="https://img.shields.io/badge/Website-rokbot.cosfoc.com-0A84FF?style=flat-square" alt="Official Website" /></a>
    <a href="https://github.com/hongfaqiu/rokbot/releases/latest"><img src="https://img.shields.io/badge/Releases-Full%20Installers-111111?style=flat-square" alt="GitHub Releases" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-AGPL--3.0--or--later%20%2B%20No%20Claude-111111?style=flat-square" alt="License" /></a>
    <a href="LICENSE#no-claude-exclusion-rider"><img src="https://img.shields.io/badge/Rider-No%20Claude-DC2626?style=flat-square" alt="No Claude Rider" /></a>
    <img src="https://img.shields.io/badge/Node-%3E%3D24.22.1-339933?style=flat-square" alt="Node.js" />
    <img src="https://img.shields.io/badge/pnpm-%3E%3D12.16.1-F69220?style=flat-square" alt="pnpm" />
    <img src="https://img.shields.io/badge/Platforms-Web%20%7C%20macOS%20%7C%20Windows%20%7C%20Linux%20%7C%20iOS%20%7C%20Android-0A84FF?style=flat-square" alt="Platforms" />
    <img src="https://img.shields.io/badge/Updates-RBDELTA1%20OTA-6366F1?style=flat-square" alt="Delta OTA" />
  </p>
</div>

<h3 align="center">A private, always-on AI team on your own server — with real computers, flagship polish, and six true native apps.</h3>

**RokBot** isn't another thin chat wrapper. It's a cleanroom, self-hosted **multi-bot AI operating system** built from the ground up. Give every bot its own persona, persistent Markdown memory, dedicated model route (**API keys + OAuth hot-reload + up to 12 fallbacks**), and an optional sandboxed Linux computer — then collaborate across **Web, macOS, Windows, Linux, native iOS (SwiftUI), and native Android (Jetpack Compose)** with **Grok Bot–caliber polish**, realtime voice, live screen takeover, and zero vendor lock-in.

> **3 Ways to Try Right Now**
> - 🌐 **Live Interactive Demo (zero install)**: Explore the real `@rokbot/web-ui` desktop & mobile workspace at [rokbot.cosfoc.com](https://rokbot.cosfoc.com)
> - ⚡ **Zero-Clone Full-Screen TUI**: Run `npx rokbot` (zero dependencies — wizard for setup, models, bots, box modes, and Tailcat)
> - 🐳 **One-Command Docker Compose**: `cd box && docker compose up -d --build` (Host + full Linux desktop sandbox)

---

## Product Intro Video

<div align="center">
  <a href="docs/assets/rokbot-intro.mp4">
    <img src="docs/assets/intro-poster.png" alt="Watch the RokBot Launch Film (1:42 · 1080p HD · Voice, SFX & BGM)" width="90%" />
  </a>
  <p><sub>Click the poster to watch the <strong>1080p HD 9-act launch film</strong> (1:42 · natural voiceover, custom SFX &amp; BGM · Interactive Canvas, Group Chat, <code>boxd</code> Cloud Computer &amp; Approvals, Realtime Voice Receipt &amp; Routing, Usage Analytics, Context Window Breakdown, Proactive Check-ins &amp; Plugin Workbench) — <a href="docs/assets/rokbot-intro.mp4">English (rokbot-intro.mp4)</a> · <a href="docs/assets/rokbot-intro-zh.mp4">中文发布会版 (rokbot-intro-zh.mp4, 2:16 · Voice, BGM, SFX &amp; Subtitles)</a></sub></p>
</div>

## Live Product Demos

| Desktop Workspace | Mobile App Experience |
| :---: | :---: |
| <img src="docs/assets/demo.webp" alt="RokBot desktop demo — multi-bot sidebar, interactive cards, syntax-highlighted code, OAuth model routing, and plugin marketplace" width="540" /> | <img src="docs/assets/demo-mobile.webp" alt="RokBot mobile demo — organic bot roster, interactive deployment form card, Bot Detail, and OAuth model settings" width="215" /> |

*Recorded from the live workspace: specialized bots (`Nova`, `Atlas`, `Pixel`, `Scout`), interactive deployment forms, syntax-highlighted code blocks, live OAuth/API model routing, and the unified plugin marketplace across both desktop and mobile.*

---

## Why Builders Love RokBot

- **🤖 Autonomous Multi-Bot Teams & Durable Memory**: Living organic avatars, distinct personas, group rooms with `@mention` delegation and collaboration drawer, human-readable **Markdown memory (`profile.md` + `log/*.md`)**, sub-agents, scheduled routines, proactive check-ins, long-task kickoff, and **lossless context compaction with visual window breakdown**.
- **🖥️ Hands, Eyes & Real Sandboxed Computers (`boxd`)**: Isolated Debian Linux desktop containers (Xvfb + Openbox + TigerVNC/noVNC, Chromium + Playwright MCP + CDP browser tools, Node.js, Python 3, CJK fonts) with up to **8 concurrent Fork desktops** and touch-friendly **live noVNC takeover** on every device — protected by approval cards, secret vault isolation, and model-assisted Auto-Review.
- **📄 In-Process VMPrint Vector PDF & Oasis Zero-Screenshot Browser**: Built-in Apache-2.0 **VMPrint** engine (`render_pdf`) compiles Markdown, Canvas, or structured JSON into publication-grade CJK/English vector PDFs directly in-process — **works out of the box even in No-Box mode**. Enable optional **Oasis** (`ROKBOT_OASIS_URL` / `ROKBOT_OASIS_LOCAL=1`) for **L1 zero-screenshot spatial browsing** (`oasis_browse` / `oasis_act` with revision-locked `@eN` handles, 0 vision tokens) plus webpage/HTML vector PDF & PNG rendering, escalating automatically from `WebSearch/WebFetch` → **Oasis (L1)** → Cloud Chromium (`L2`) → Desktop GUI (`L3`).
- **🔀 Any Model, OAuth Hot-Reload & Up to 12 Fallbacks**: Mix API keys and direct **OAuth login** (OpenAI, Claude, Gemini, GitHub Copilot, Qwen, or custom OpenAI/Anthropic endpoints). Bind a primary model plus **up to 12 ordered fallbacks per bot**, switch live **without restarting the Host**, and track tokens & costs in real time.
- **📱 Six True Native Platforms — Not Web Wrappers**: **Web** (React 19 + Vite), **Desktop** (Electron), **native iOS (SwiftUI)**, and **native Android (Kotlin + Jetpack Compose)** share one typed protocol and design-token system — complete with **38 locales**, haptics, fluid gestures, swipeable media lightbox, **`RBDELTA1` binary delta OTA** via Cloudflare R2 CDN, Host cloud self-update, and one-click Box image upgrades.
- **🎙️ Realtime Voice, Live Canvas & Coding Workbench**: Low-latency VAD voice calls, streaming dictation, inline voice-note transcription & continuous playback; live HTML/JS **Interactive Canvas** with controlled share links; and built-in **Coding Workbench** (Codex / Claude Code sessions + Git diff).
- **🧩 Hot-Plug Plugin Platform v2 & Deep `agy-remote` Integration**: Full **API v2 hot-plug architecture** with third-party HTTPS registries, live reload & semver upgrades, **hot-overriding built-in plugins (with one-click revert)**, dynamic system-prompt injection, generic `/plugins/<id>/*` HTTP/WS proxy routing, **cross-plugin event triggers that automatically wake any Bot**, and **Desktop Plugin SDK v2** (`fs.watch` hot-reload + scoped permissions). Powered by flagship plugin **`agy-remote` v1.2** — auto-discovering local Antigravity Desktop over LAN/Tailcat so Bots can list projects & conversations, start/continue/cancel tasks, approve interactions via Connect RPC right inside chat, and auto-wake Bots when tasks finish or await input.
- **🔐 Built-in Tailcat P2P + `npx rokbot` Full-Screen TUI**: Encrypted remote access with QR pairing (no public IP or port forwarding needed), paired with a zero-dependency terminal UI to manage deployments, models, bots, box modes, external Tailcat, and diagnostics from anywhere.

---

## Featured Highlights

### VMPrint Vector PDF & Oasis Zero-Screenshot Browser

| Capability | Enablement | Auto-Trigger Scenarios |
| :--- | :--- | :--- |
| **VMPrint** (`render_pdf`) | **Default ON** *(works in `No-Box` mode)* | Formal & multi-page CJK/English PDFs (reports, contracts, resumes, manuals, academic papers), structured JSON layouts, and Canvas-to-PDF export — sent straight into chat |
| **Oasis** (`oasis_*`) | Opt-in via `ROKBOT_OASIS_URL` or `ROKBOT_OASIS_LOCAL=1` | L1 zero-screenshot browsing, forms, clicks, and structured extraction (`@eN` SDL handles, 0 vision tokens) plus webpage/HTML/Canvas vector PDF & PNG rendering |
| **Auto-Escalation** | Built-in router | `WebSearch / WebFetch` → **Oasis (L1)** → Cloud Chromium `box_browser_*` (**L2**, complex SPAs / auth debugging) → Desktop GUI (**L3**, native OS dialogs) |

### Hot-Plug Plugin Platform v2 & `agy-remote` v1.2

- **True Hot-Plug Lifecycle**: Third-party HTTPS registries, live reload, semver upgrades, **hot-override of built-in plugins (one-click revert)**, dynamic `promptInstructions` injection scoped to enabled plugins, generic `/plugins/<id>/*` HTTP/WS proxy dispatch, and **Desktop Plugin SDK v2** (`fs.watch` hot-reload + scoped permissions).
- **Cross-Plugin Event Triggers**: Subscribe to any plugin event (`*` wildcard, cooldown dedupe, one-shot rules, multi-tenant isolation) to emit notifications or **automatically wake any target Bot**.
- **`agy-remote` v1.2 Deep Chat Control**: Bridges local Antigravity Desktop over LAN/Tailcat with 16 chat tools (`projects`, `conversations`, `read_conversation`, `start_task`, `send_message`, `cancel_task`, `respond_interaction`, `update_conversation`, `watch`, `triggers`, etc.) — control Antigravity straight from RokBot chat and receive automatic Bot alerts on `task_done` or `waiting_for_user`.

---

## Deployment Modes: Resource Footprint & Capabilities

RokBot cleanly separates its control plane (`@rokbot/host`) from its execution backend (`box`), giving you **4 flexible deployment modes** — from a tiny 1C/512MB VPS up to multi-machine compute pools. **All core AI workspace features (multi-bot rooms, Markdown memory, OAuth routing, voice, Canvas, in-process VMPrint vector PDF publishing, hot-plug plugins & Bot-wake triggers, approvals, and paired-desktop local execution) remain 100% available in every mode.**

| Mode | `ROKBOT_BOX_MODE` | Architecture | Min Resources | Recommended | Shell & Filesystem | GUI / Browser / noVNC | Isolation | Best For |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Container Box** *(default)* | `local` | Docker Compose running `host` + isolated `boxd` desktop container | **2 vCPU / 4 GB RAM**<br/>~6–10 GB disk | **4 vCPU / 8 GB RAM**<br/>20 GB+ disk | Full isolated Linux Shell & workspace FS | Full Linux GUI + Chromium/Playwright CDP + live noVNC + up to 8 Fork desktops | **Strong** (container sandbox) | Most personal self-hosting & team deployments needing full power + safety |
| **Host Machine** | `host` | No Docker — Host runs directly (`HostLocalBoxClient`); deployment machine is the Box | **1 vCPU / 512 MB–1 GB RAM**<br/>~300–500 MB disk | **2 vCPU / 2 GB+ RAM** | Direct access to host toolchains (Git, Node, Python, Xcode, GPU) | Optional: requires host graphical session & `hostGuiEnabled`; noVNC needs external `hostVncUrl` | Process-scoped (no container isolation) | Mac mini, spare laptops, Docker-free setups, or direct local dev collaboration |
| **Remote Box Pool** | `remote` | Lightweight VPS/NAS Host connects over LAN / HTTPS / Tailcat to 1+ remote `boxd` servers | Host: **1C / 512 MB–1 GB**<br/>Per Box: **2C / 4 GB** | Host: **1C / 1 GB**<br/>Per Box: **4C / 8 GB+** | 100% parity with Container Box (across multiple boxes) | 100% parity with Container Box (GUI, CDP, noVNC, Fork desktops) | **Strong** (separate host/VM) | Always-on low-cost VPS Host + beefy home/workstation compute, or **multi-tenant isolation** |
| **No-Box** | `none` | `@rokbot/host` only; server-side cloud computers disabled | **1 vCPU / 512 MB RAM**<br/>~300 MB disk | **1 vCPU / 1 GB RAM** | Server-side cloud Shell/FS disabled (`E_NO_BOX`) | Server-side cloud browser & noVNC disabled | Highest (no server-side exec) | Ultra-low-budget 1C512M–1G VPS, pure AI chat/memory/voice/Canvas, or locked-down servers |

> **Resource & Security Notes**
> - **Typical memory usage**: `none` idles around **100–200 MB**; `host` idles around **120–250 MB** (tool runs use host memory directly); `local` (`host + box`) idles around **550–900 MB**, with Chromium/Playwright peaking at **~1.5–3 GB** (`docker-compose.yml` sets `shm_size: 1gb`). Built-in quota presets are `standard: 2C4G` and `high: 4C8G`.
> - **Host-mode guardrails**: `host` mode defaults to a workspace allowlist (`hostWorkspaceDir` + `hostAllowedRoots`), automatically scrubs sensitive Host env vars (`ROKBOT_ADMIN_PASSWORD`, `ROKBOT_VAULT_MASTER_KEY`, `ROKBOT_BOX_TOKEN`), and blocks sensitive system paths (`/proc`, `/sys`, `/etc/shadow`, etc.). Both `hostFullFs` and `hostGuiEnabled` are opt-in.
> - **Local desktop power even in No-Box mode**: Disabling server-side boxes still lets bots work with **explicitly granted folders and tools on your paired RokBot Desktop app**.
> - **Mix & Match per Bot or User**: Combine all 4 modes live in `/admin/` or the `rokbot` TUI without reinstalling — e.g. Coding Bot → `4C8G` Remote Box, Ops Bot → Host mode, Everyday Assistant → No-Box.

---

## Product Comparison

How does RokBot compare with leading AI agent workspaces? Below is an objective comparison based on publicly available documentation and product positioning as of December 2026.

| Feature | **RokBot** | **Grok Bot** | **Rakazo** | **OpenBot** *(CopilotKit)* | **OpenClaw** |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **Hosting & Data Control** | Self-hosted (**4 flexible deployment modes**) | Hosted SaaS (cloud only) | Self-hosted (Docker) or Cloud | Local / Docker / K8s or Cloud | Self-hosted (local / VPS) |
| **Multi-Bot Teams & Memory** | Yes — dedicated roles, rooms & Markdown memory | Yes — parallel bots & delegation | Yes — role templates & shared learning | Yes — structured teams & channels | Session routing & Markdown workflows |
| **Sandboxed Bot Computers** | Yes — `boxd` + GUI + **noVNC** + **8 Fork desktops** | Yes — persistent cloud VMs | Yes — Docker / E2B / Daytona | Yes — sandboxed browser & shell | Host / container shell (user-managed) |
| **UX Polish & Fluidity** | **Grok Bot–caliber polish** — living avatars, smooth motion, zero-jank scrolling | Consumer-grade flagship reference UX | Functional, developer-oriented UI | Structured dashboard / enterprise UI | CLI & chat-app native |
| **Mobile App Maturity** | **Mature native SwiftUI & Compose** — full parity, haptics, gestures, media lightbox | Polished native mobile apps | Early/rough companion experience | Early/rough companion experience | Relies on 3rd-party chat apps |
| **Native Clients** | Web, macOS, Win, Linux, **iOS & Android** | Web, Desktop, Mobile, Slack/Teams/X | Web, Desktop, iOS & Android | Web, Desktop, iOS & Android | Chat apps (WhatsApp/Telegram/Discord/etc.) + Web/CLI |
| **Realtime Voice & Notes** | Yes — calls + inline transcript & auto-play | Yes — native speech-to-speech | Yes — pluggable TTS/STT providers | Multimodal voice support | Via chat channels / plugins |
| **Model Flexibility & OAuth** | API keys + **OAuth hot-reload + up to 12 fallbacks** | Closed (xAI models only) | BYOM (API keys + Ollama / LM Studio) | BYOM + existing AI subscriptions + AG-UI | BYOM (API keys + Ollama) |
| **Interactive Canvas / GenUI** | Yes — live HTML/JS Canvas + share links | Limited | Artifacts / Markdown routines | Yes — Generative UI widgets | Primarily text / chat attachments |
| **Vector PDF & Zero-Screenshot Browser** | **Yes — in-process VMPrint PDF (works in No-Box) + optional Oasis L1 (`@eN` SDL → L2 Chromium)** | Cloud sandbox export / vision browser | Markdown export / sandbox browser | Standard browser / chat attachments | Via external scripts / browser skills |
| **Built-in NAT Traversal** | **Yes — integrated Tailcat + QR pairing** | N/A (cloud-hosted) | User-configured / Cloud | User-configured / Cloud | User-configured / VPS |
| **Hot-Plug Plugins & Event Triggers** | **Plugin Platform v2 — hot-reload, built-in override, Bot-wake triggers, UI slots & deep `agy-remote` RPC** | Proprietary integrations | MCP & app connectors | MCP, Composio & AG-UI | 20+ messaging channels & skills |
| **Delta OTA Updates** | **Yes — `RBDELTA1` + Cloudflare CDN** | Managed by vendor | Standard releases | Standard releases | Manual / container pull |
| **Pricing** | Free self-hosting (AGPLv3) / Commercial license | Paid subscription | Free self-host / Cloud `$15–$199+/mo` | Free core / Cloud from `~$5/mo` + Enterprise | Free self-host (pay LLM/VPS only) |
| **License** | `AGPL-3.0-or-later + No Claude` (commercial available) | Proprietary | Apache-2.0 | MIT (core template) | Open source |

---

## Screenshots

| Desktop Workspace | Mobile Chat | Mobile Bot Roster |
| :---: | :---: | :---: |
| <img src="docs/assets/screenshots/en/desktop-chat.webp" width="380" alt="Desktop Chat (English)" /> | <img src="docs/assets/screenshots/en/mobile-chat.webp" width="175" alt="Mobile Chat (English)" /> | <img src="docs/assets/screenshots/en/mobile-workspace.webp" width="175" alt="Mobile Bot Roster (English)" /> |

| Interactive Canvas | Token & Cost Analytics | Plugin Marketplace |
| :---: | :---: | :---: |
| <img src="docs/assets/screenshots/en/canvas-share.webp" width="260" alt="Interactive Canvas (English)" /> | <img src="docs/assets/screenshots/en/usage-analytics.webp" width="260" alt="Usage Analytics (English)" /> | <img src="docs/assets/screenshots/en/plugins-marketplace.webp" width="260" alt="Plugin Marketplace (English)" /> |

---

## Architecture

```mermaid
flowchart LR
  subgraph Clients["Native Clients"]
    Web["Web UI (React 19)"]
    Desktop["Desktop (Electron)"]
    Android["Android (Compose)"]
    iOS["iOS (SwiftUI)"]
  end

  subgraph Core["Self-Hosted Control Plane"]
    Host["@rokbot/host<br/>(HTTP / SSE / WS / SQLite)"]
  end

  subgraph Exec["Execution Backends (Mix & Match per Bot)"]
    LocalBox["local: Container boxd<br/>(GUI / CDP / noVNC / 8 Forks)"]
    HostMode["host: Host Machine<br/>(No Docker / Allowlist)"]
    RemoteBox["remote: Remote Box Pool<br/>(Decoupled / Multi-Tenant)"]
    NoBox["none: No-Box<br/>(Ultra-Light / AI Core)"]
  end

  CDN["Cloudflare R2 + CDN<br/>(RBDELTA1 Delta OTA)"]

  Web & Desktop & Android & iOS <-->|"REST / SSE / WebSocket / Tailcat"| Host
  Host <-->|"rokbot-box/v1"| LocalBox
  Host <-->|"HostLocalBoxClient"| HostMode
  Host <-->|"HTTPS / Tailcat"| RemoteBox
  Host -.->|"cloud exec disabled"| NoBox
  Desktop & Android & iOS -.->|"Update Check / Delta Patch"| CDN
```

---

## Quick Start

> **Prebuilt Installers & Downloads**
> - **Official Website & Live Demo**: [https://rokbot.cosfoc.com](https://rokbot.cosfoc.com)
> - **Full Multi-Platform Installers (GitHub Releases)**: [https://github.com/hongfaqiu/rokbot/releases/latest](https://github.com/hongfaqiu/rokbot/releases/latest)
> - **Cloudflare R2 CDN & Delta OTA Hub**: [https://updates.rokbot.cosfoc.com/](https://updates.rokbot.cosfoc.com/)

### Option 1: Zero-Clone `npx rokbot` Full-Screen TUI (Easiest)

```bash
# Open the interactive terminal GUI (Node.js >= 20, zero runtime deps)
npx rokbot

# Or initialize & start a specific mode in one command:
# 1) Host Machine mode (no Docker — great for Mac mini / workstations)
npx rokbot init --mode native --box-mode host --start

# 2) Ultra-light No-Box mode (great for 1C512M–1G VPS)
npx rokbot init --mode native --box-mode none --start

# 3) Full Container Box mode via Docker (recommended for 2C4G+ servers)
npx rokbot init --mode docker --box-mode local --start
```

### Option 2: Docker Compose (Host + Box)

```bash
cd box
docker compose up -d --build
```

Default endpoints:
- **Host Web UI & API**: `http://127.0.0.1:18990` (Workspace `/web/`, Admin Console `/admin/`)
- **Box Exec / Window**: `127.0.0.1:13370` / `127.0.0.1:13390`
- **Box noVNC**: `127.0.0.1:16080` / `127.0.0.1:16081`

See [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) for environment variables, remote Box registration, Tailcat remote access, and backups.

### Option 3: Local Source Development & Mobile Builds

Requirements: **Node.js ≥ 24.22.1**, **pnpm ≥ 12.16.1**

```bash
pnpm install
pnpm --filter @rokbot/protocol build && pnpm --filter @rokbot/protocol test
pnpm --filter @rokbot/design-tokens build
pnpm --filter @rokbot/host build && pnpm --filter @rokbot/host test
pnpm --filter @rokbot/web-ui build && pnpm --filter @rokbot/web-ui test
pnpm --filter @rokbot/desktop build && pnpm --filter @rokbot/desktop test
```

- **Android**: `cd android && ./gradlew :app:testDebugUnitTest` (release APK: `:app:assembleRelease`)
- **iOS**: Open `ios/` with Xcode or run `swift test`

Full packaging and code-signing instructions live in [docs/CLIENTS.md](docs/CLIENTS.md).

---

## Documentation

- [Architecture Overview](docs/ARCHITECTURE.md)
- [Deployment & Operations Guide (4 Modes)](docs/DEPLOYMENT.md)
- [Cross-Platform Client Builds & Signing](docs/CLIENTS.md)
- [Plugin System & Developer Guide](docs/PLUGINS.md)
- [API Contract](spec/API_CONTRACT.md) · [UX Specification](spec/UX_SPEC.md)
- [Security Policy](SECURITY.md) · [Contributing](CONTRIBUTING.md)

---

## License

Copyright © 2026 RokBot contributors.

Licensed under the **[GNU AGPL-3.0-or-later + No Claude Exclusion Rider](LICENSE)** (`LicenseRef-AGPL-3.0-or-later-NoClaude`, [GNU AGPLv3](https://www.gnu.org/licenses/agpl-3.0.en.html)). You are free to use, self-host, modify, and share RokBot (including internal team and business self-hosting); distributed or network-hosted modifications must disclose source code under the same terms, including the No Claude Exclusion Rider. Alternative commercial licenses (without AGPL copyleft obligations, e.g. for closed-source integration or white-label distribution) are available separately — contact the copyright holder via the repository page.

> **Branch note:** The current `main` branch code is 100% self-developed and licensed as above. The archived `legacy-main` branch retains its original historical license.
