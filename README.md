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
    <a href="https://testflight.apple.com/join/fkxkCeAz"><img src="https://img.shields.io/badge/TestFlight-iOS%20Public%20Beta-0A84FF?style=flat-square" alt="iOS TestFlight" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-AGPL--3.0--or--later%20%2B%20No%20Claude-111111?style=flat-square" alt="License" /></a>
    <a href="LICENSE#no-claude-exclusion-rider"><img src="https://img.shields.io/badge/Rider-No%20Claude-DC2626?style=flat-square" alt="No Claude Rider" /></a>
    <img src="https://img.shields.io/badge/Platforms-Web%20%7C%20macOS%20%7C%20Windows%20%7C%20Linux%20%7C%20iOS%20%7C%20Android-0A84FF?style=flat-square" alt="Platforms" />
  </p>
</div>

<h3 align="center">A private, always-on AI team on your own server — with real computers, flagship polish, and six true native apps.</h3>

**RokBot** isn't another thin chat wrapper. It's a cleanroom, self-hosted **multi-bot AI operating system** built from the ground up. Give every bot its own persona, persistent Markdown memory, dedicated model route (**API keys + OAuth hot-reload + up to 12 fallbacks**), and an optional sandboxed Linux computer — then collaborate across **Web, macOS, Windows, Linux, native iOS (SwiftUI), and native Android (Jetpack Compose)** with **Grok Bot–caliber polish**, realtime voice, live screen takeover, and zero vendor lock-in.

> **3 Ways to Try Right Now**
> - 🌐 **Live Interactive Demo**: Zero-install preview at [rokbot.cosfoc.com](https://rokbot.cosfoc.com)
> - ⚡ **Zero-Clone Full-Screen TUI**: `npx rokbot` (zero deps — setup, models, bots, box modes & Tailcat)
> - 🐳 **One-Command Docker Compose**: `cd box && docker compose up -d --build` (Host + Linux sandbox)

---

## Product Showcase

<div align="center">
  <a href="https://rokbot.cosfoc.com/media/rokbot-intro.mp4?v=0.1.25-studio2">
    <img src="docs/assets/intro-poster.png" alt="Watch the RokBot Launch Film (1080p, 1:32)" width="90%" />
  </a>
  <p><strong>▶ Click the cover to play 1080p HD video</strong> — <a href="https://rokbot.cosfoc.com/media/rokbot-intro.mp4?v=0.1.25-studio2">English (1:32)</a> · <a href="https://rokbot.cosfoc.com/media/rokbot-intro-zh.mp4?v=0.1.25-studio2">中文版 (1:31)</a> · <a href="https://rokbot.cosfoc.com/en/#video">Watch on Website</a></p>
</div>

| Desktop Workspace | Mobile App Experience |
| :---: | :---: |
| <img src="docs/assets/demo.webp" alt="RokBot desktop demo" width="540" /> | <img src="docs/assets/demo-mobile.webp" alt="RokBot mobile demo" width="215" /> |

*Live capture: specialized bots (`Nova`, `Atlas`, `Pixel`, `Scout`), interactive cards, code highlighting, OAuth routing, and the plugin marketplace.*

<details>
<summary>More Screenshots (Desktop, Mobile, Canvas, Analytics &amp; Plugins)</summary>

| Desktop Workspace | Mobile Chat | Mobile Bot Roster |
| :---: | :---: | :---: |
| <img src="docs/assets/screenshots/en/desktop-chat.webp" width="380" alt="Desktop Chat (English)" /> | <img src="docs/assets/screenshots/en/mobile-chat.webp" width="175" alt="Mobile Chat (English)" /> | <img src="docs/assets/screenshots/en/mobile-workspace.webp" width="175" alt="Mobile Bot Roster (English)" /> |

| Interactive Canvas | Token & Cost Analytics | Plugin Marketplace |
| :---: | :---: | :---: |
| <img src="docs/assets/screenshots/en/canvas-share.webp" width="260" alt="Interactive Canvas (English)" /> | <img src="docs/assets/screenshots/en/usage-analytics.webp" width="260" alt="Usage Analytics (English)" /> | <img src="docs/assets/screenshots/en/plugins-marketplace.webp" width="260" alt="Plugin Marketplace (English)" /> |

</details>

---

## Why Builders Love RokBot

- **🤖 Autonomous Multi-Bot Teams & Durable Memory**: Living organic avatars, group rooms with `@mention` delegation, human-readable Markdown memory (`profile.md` + `log/*.md`), proactive check-ins, and lossless context compaction.
- **🖥️ Hands, Eyes & Real Sandboxed Computers (`boxd`)**: Isolated Debian Linux desktops with Chromium/Playwright, up to **8 concurrent Fork desktops**, and touch-friendly **live noVNC takeover** — guarded by approval cards, secret vault isolation, and Auto-Review.
- **📄 In-Process Vector PDF & Zero-Screenshot Browser**: Built-in **VMPrint** generates publication-grade CJK/English vector PDFs in-process (even in **No-Box** mode); optional **Oasis** adds L1 zero-screenshot browsing (0 vision tokens) with automatic `Web → Oasis → Cloud Chromium → Desktop GUI` escalation.
- **🔀 Any Model, OAuth Hot-Reload & 12 Fallbacks**: Mix API keys and direct **OAuth login** (OpenAI, Claude, Gemini, GitHub Copilot, Qwen, custom endpoints). Switch per bot **without restarting the Host**, backed by realtime token & cost analytics.
- **📱 Six True Native Platforms — Not Web Wrappers**: **Web**, **Electron Desktop**, **native SwiftUI iOS**, and **native Jetpack Compose Android** share one typed protocol and design-token system — with **38 locales**, haptics, gestures, and **`RBDELTA1` binary delta OTA** via Cloudflare R2 CDN.
- **🎙️ Realtime Voice, Live Canvas & Coding Workbench**: Low-latency VAD voice calls with inline voice-note transcription, shareable HTML/JS **Interactive Canvas**, and built-in **Coding Workbench** (Codex / Claude Code + Git diff).
- **🧩 Hot-Plug Plugin Platform v2 & `agy-remote`**: Third-party HTTPS registries, live reload, **built-in override with one-click revert**, and **cross-plugin event triggers that auto-wake Bots** — plus flagship **`agy-remote`** bridging local Antigravity Desktop right into chat.
- **🔐 Built-in Tailcat P2P + `npx rokbot` TUI**: Encrypted remote access with QR pairing (no public IP or port forwarding) alongside a zero-dependency full-screen terminal UI to manage deployments, models, bots, and diagnostics.

---

## Deployment Modes

RokBot cleanly separates its control plane (`@rokbot/host`) from its execution backend (`box`), scaling from a tiny 1C/512MB VPS to multi-machine compute pools. **All core AI capabilities stay 100% available in every mode**, and you can mix and match modes live per bot.

| Mode (`ROKBOT_BOX_MODE`) | Min / Recommended | Execution Capabilities | Best For |
| :--- | :--- | :--- | :--- |
| **Container Box** (`local`, default) | `2C/4G` · rec `4C/8G+` | Isolated Linux Shell, GUI, Chromium/Playwright, noVNC, up to 8 Fork desktops | Most personal & team deployments |
| **Host Machine** (`host`) | `1C/512M–1G` · rec `2C/2G+` | Direct host toolchains (no Docker; workspace allowlist & env scrubbing) | Mac mini / spare laptops / Docker-free setups |
| **Remote Box Pool** (`remote`) | Host `1C/512M` + Box `2C/4G+` | Full Container Box parity across 1+ remote `boxd` nodes over LAN / Tailcat | Low-cost VPS Host + beefy workstation / multi-tenant |
| **No-Box** (`none`) | `1C/512M` · rec `1C/1G` | Server-side cloud exec disabled; paired RokBot Desktop still runs authorized local tools | Ultra-light VPS / pure AI chat, voice & Canvas |

See [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) for memory benchmarks, security guardrails, environment variables, and remote Box registration.

---

## Product Comparison

Objective comparison based on public documentation and product positioning (as of December 2026):

| Feature | **RokBot** | **Grok Bot** | **Rakazo** | **OpenBot** *(CopilotKit)* | **OpenClaw** |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **Hosting & Data Control** | Self-hosted (**4 flexible modes**) | Hosted SaaS only | Self-hosted (Docker) / Cloud | Local / Docker / K8s / Cloud | Self-hosted (local / VPS) |
| **Multi-Bot & Memory** | Roles, rooms & Markdown memory | Parallel bots & delegation | Role templates & shared learning | Structured teams & channels | Session routing & Markdown |
| **Sandboxed Computers** | `boxd` Linux GUI + **noVNC** + **8 Forks** | Persistent cloud VMs | Docker / E2B / Daytona | Sandboxed browser & shell | Host / container shell |
| **Native Clients & UX Polish** | **6 true native apps** · **Grok Bot–caliber polish** · **mature SwiftUI & Compose** | Flagship consumer apps & Slack/Teams/X | Rough mobile companion | Rough mobile companion | Relies on 3rd-party chat apps + Web/CLI |
| **Model Routing & OAuth** | API keys + **OAuth hot-reload + 12 fallbacks** | Closed (xAI only) | BYOM (API keys + Ollama) | BYOM + subscriptions + AG-UI | BYOM (API keys + Ollama) |
| **Voice, Canvas & Vector PDF** | Realtime voice, live Canvas, **in-process VMPrint PDF** & optional **Oasis** zero-screenshot | Native voice, limited Canvas, cloud export | Pluggable TTS/STT, Artifacts, MD export | Multimodal voice, GenUI, standard browser | Via chat channels / plugins / scripts |
| **Plugins & Event Triggers** | **Plugin Platform v2** — hot-reload, built-in override, Bot-wake triggers & `agy-remote` RPC | Proprietary integrations | MCP & app connectors | MCP, Composio & AG-UI | 20+ messaging channels & skills |
| **Remote Access & OTA** | **Tailcat + QR pairing** & **`RBDELTA1` delta OTA** (Cloudflare CDN) | Vendor-hosted & managed | User-configured / standard releases | User-configured / standard releases | User-configured / manual pull |
| **Pricing & License** | Free self-host (`AGPL-3.0-or-later + No Claude`) / Commercial available | Paid subscription (Proprietary) | Free self-host / Cloud `$15–$199+/mo` (Apache-2.0) | Free core / Cloud `~$5/mo+` (MIT) | Free self-host (Open source) |

---

## Quick Start

**Downloads**: [Official Website & Live Demo](https://rokbot.cosfoc.com) · [GitHub Releases](https://github.com/hongfaqiu/rokbot/releases/latest) · [iOS TestFlight](https://testflight.apple.com/join/fkxkCeAz) · [Cloudflare R2 OTA CDN](https://updates.rokbot.cosfoc.com/)

### Option 1: Zero-Clone `npx rokbot` TUI (Recommended)

```bash
npx rokbot                                               # Interactive full-screen TUI
npx rokbot init --mode native --box-mode host --start    # Host Machine (no Docker)
npx rokbot init --mode native --box-mode none --start    # Ultra-light No-Box (1C/512M–1G)
npx rokbot init --mode docker --box-mode local --start   # Full Container Box via Docker
```

### Option 2: Docker Compose (Host + Box)

```bash
cd box && docker compose up -d --build
```

Default Web UI & Admin Console: `http://127.0.0.1:18990` (`/web/`, `/admin/`). Upgrading from a legacy Docker Host or archive? See [docs/MIGRATION.md](docs/MIGRATION.md).

For ports, env vars, Tailcat, and remote Box setup see [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md); for building from source and client signing see [docs/CLIENTS.md](docs/CLIENTS.md).

---

## Documentation

- [Architecture Overview](docs/ARCHITECTURE.md) · [Deployment & Operations (4 Modes)](docs/DEPLOYMENT.md) · [Legacy Migration Guide](docs/MIGRATION.md)
- [Client Builds & Signing](docs/CLIENTS.md) · [Plugin System & Developer Guide](docs/PLUGINS.md)
- [API Contract](spec/API_CONTRACT.md) · [UX Specification](spec/UX_SPEC.md)
- [Security Policy](SECURITY.md) · [Contributing](CONTRIBUTING.md)

---

## License

Copyright © 2026 RokBot contributors.

Licensed under **[GNU AGPL-3.0-or-later + No Claude Exclusion Rider](LICENSE)** (`LicenseRef-AGPL-3.0-or-later-NoClaude`, [GNU AGPLv3](https://www.gnu.org/licenses/agpl-3.0.en.html)). Free to use, self-host (including team and business internal use), modify, and share; distributed or network-hosted modifications must disclose source under the same terms, including the No Claude Exclusion Rider. Commercial licenses without AGPL copyleft obligations are available separately via the repository page.

> **Branch note:** `main` is 100% self-developed under the license above. The archived `legacy-main` branch retains its original historical license.

---

## Friends & Community

- [**LINUX DO**](https://linux.do) — A vibrant developer & open-source tech community
