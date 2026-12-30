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

<h1 align="center">RokBot</h1>
<h3 align="center">A private, always-on AI team on your own server — with real computers, flagship polish, and six true native apps.</h3>

**RokBot** isn't another thin chat wrapper. It's a cleanroom, self-hosted **multi-bot AI operating system** built from the ground up. Give every bot its own persona, persistent Markdown memory, dedicated model route (**API keys + OAuth hot-reload + up to 12 fallbacks**), and an optional sandboxed Linux computer — then collaborate across **Web, macOS, Windows, Linux, native iOS (SwiftUI), and native Android (Jetpack Compose)** with **Grok Bot–caliber polish**, realtime voice, live screen takeover, and zero vendor lock-in.

> **3 Ways to Try Right Now**
> - 🌐 **Live Interactive Demo**: Zero-install preview at [rokbot.cosfoc.com](https://rokbot.cosfoc.com)
> - ⚡ **Zero-Clone Full-Screen TUI**: `npx rokbot` (zero deps — setup, models, bots, box modes & Tailcat)
> - 🐳 **One-Command Docker Compose**: `cd box && docker compose pull && docker compose up -d` (prebuilt GHCR images; use `docker compose up -d --build` to build from source)

---

## Product Showcase

<div align="center">
  <table>
    <tr>
      <th align="center" colspan="2">RokBot 0.3 Launch Film (Latest)</th>
    </tr>
    <tr>
      <td align="center" colspan="2">
        <a href="https://rokbot.cosfoc.com/media/rokbot-intro.mp4?v=0.3.0">
          <img src="docs/assets/intro-poster.png" alt="Watch the RokBot 0.3 Launch Film (1080p, 1:40)" width="88%" />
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
          <img src="docs/assets/intro-poster-v02.png" alt="Watch the RokBot 0.2 Film (1080p, 1:24)" width="100%" />
        </a><br />
        <a href="https://rokbot.cosfoc.com/media/rokbot-intro-v02.mp4?v=0.2.0">English (1:24)</a> · <a href="https://rokbot.cosfoc.com/media/rokbot-intro-v02-zh.mp4?v=0.2.0">中文版 (1:22)</a>
      </td>
      <td align="center" width="50%">
        <a href="https://rokbot.cosfoc.com/media/rokbot-intro-v1.mp4?v=1.0">
          <img src="docs/assets/intro-poster-v1.png" alt="Watch the RokBot 0.1 Intro Film (1080p, 1:32)" width="100%" />
        </a><br />
        <a href="https://rokbot.cosfoc.com/media/rokbot-intro-v1.mp4?v=1.0">English (1:32)</a> · <a href="https://rokbot.cosfoc.com/media/rokbot-intro-v1-zh.mp4?v=1.0">中文版 (1:31)</a>
      </td>
    </tr>
  </table>
  <p><strong>▶ Click any cover to play 1080p HD video</strong> — or <a href="https://rokbot.cosfoc.com/en/#video">watch all three on the website</a></p>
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

| Point & Chat + Bot Search | Live Screen-Vision CallBar | Desktop Quick Access | Floating CUA Approval |
| :---: | :---: | :---: | :---: |
| <img src="docs/assets/screenshots/en/spotlight-quick-ask.png" width="220" alt="Point &amp; Chat with Searchable Bot Picker" /> | <img src="docs/assets/screenshots/en/callbar-live-vision.png" width="180" alt="Click-Through Live Screen-Vision CallBar" /> | <img src="docs/assets/screenshots/en/desktop-quick-access.png" width="220" alt="Desktop Quick Access Top-Level Settings" /> | <img src="docs/assets/screenshots/en/floating-approval.png" width="200" alt="Transparent Floating CUA Approval Card" /> |

</details>

---

## Why Builders Love RokBot

- **📞 Proactive Incoming Calls & Barge-In Voice**: Opt-in Bot-initiated voice calls across desktop and mobile. Barge-in ASR keeps your opening words intact, backed by isolated voice workers so heavy background tasks never stall calls — alongside the click-through live screen-vision **CallBar**, in-call task cancellation, auto-redial, iOS hardware AEC & streaming dictation.
- **⚡ Non-Blocking Background Workers & Task Capsule**: Background workers (`DispatchWorkerTask` / `spawn_subagent`) keep the main chat responsive while heavy tools execute. ~200ms 4-way running-turn interjection (`continue`, `redirect`, `pause`, `answer`) routes follow-ups on the fly, paired with a flicker-free **Task Capsule** control popover.
- **🎓 Teach by Demo & Watch-Along Screen Memory**: Record screen actions, voice narration, and pen drawing/annotations simultaneously to turn walkthroughs into saveable, runnable skill drafts. Watch-Along screen memory recalls pages and numbers you checked during a call.
- **🧩 Smart Rotating Widgets & Lock-Screen Live Updates**: 4×2 and 2×2 rotating home-screen widgets on **iOS WidgetKit** and **Android Glance**, plus **iOS Dynamic Island** and **Android Live Updates** surfacing live task progress and one-tap approvals.
- **💻 Unified Coding Workbench & MCP Bridge**: Steer coding sessions across Desktop and Mobile remote with live terminal streaming, diff review, and ACP support — plus a **Unified MCP Bridge** panel to configure tools once and share them across clients.
- **🖱️ Background Non-Intrusive CUA & Per-Computer Permissions**: Uses `trycua cua-driver` (`axPress`) to click, fill, and submit forms in background windows without stealing your mouse pointer, backed by per-computer permissions, `cua_batch`, live stop cards, and transparent floating approvals.
- **🧠 99% KV Cache, Multi-Thread Contexts & Memory v2**: Cross-turn prefix reuse hits ~99% with ~0.3s local TTFT. Separate main and worker context threads support scoped compaction, paired with **Memory v2 & encrypted Vault**, group rooms with `@mention` delegation, and human-readable Markdown memory (`agents/<id>/memory/profile.md`, synced to SQLite `memory_items` / `agent_memory` with FTS5 search; legacy `log/*.md` files are only merged during migration).
- **🎯 Point & Chat, Cloud Computers & Shared Browser**: Transparent click-through floating desktop Bot (`Option + Space` global screen pick, `Tab` Bot switch); isolated `boxd` Linux desktops with LibreOffice, stealth Chromium/Playwright, up to **8 concurrent Fork desktops**, **noVNC** takeover, **Shared Browser** login sync, and Instabox **30-min idle auto-suspend**.
- **📄 Canvas Pin Annotations, Routines & Multi-Tenant Privacy**: Pin/region/text Canvas feedback cards, built-in **VMPrint** vector PDF (works in No-Box mode), optional **Oasis** L1 zero-screenshot browser, **7-mode visual routines** across all 6 platforms (no raw Cron), `Cmd/Ctrl+L` quote composer, FTS5 search, unlimited file uploads, and strict data-plane / control-plane multi-tenant isolation.
- **🔀 OAuth 2.1 Hot-Reload, Six Native Apps & Delta OTA**: Mix API keys and **OAuth 2.1 DCR** logins with up to 12 fallback tiers and live cost analytics; **Web**, **Electron Desktop**, **native SwiftUI iOS** (TestFlight public beta), and **native Jetpack Compose Android** share 38 locales, fast reconnect, Tailcat QR pairing, Plugin Platform v2, and Cloudflare R2 **`RBDELTA1` delta OTA**.

---

## Deployment Modes

RokBot cleanly separates its control plane (`@rokbot/host`) from its execution backend (`box`), scaling from a tiny 1C/512MB VPS to multi-machine compute pools. **All core AI capabilities stay 100% available in every mode**, and you can mix and match modes live per bot.

| Mode (`ROKBOT_BOX_MODE`) | Min / Recommended | Execution Capabilities | Best For |
| :--- | :--- | :--- | :--- |
| **Container Box** (`local`, default) | `2C/4G` · rec `4C/8G+` | Isolated Linux Shell, GUI, Chromium/Playwright, noVNC, up to 8 Fork desktops | Most personal & team deployments |
| **Host Machine** (`host`) | `1C/512M–1G` · rec `2C/2G+` | Direct host toolchains (no Docker; workspace allowlist & env scrubbing) | Mac mini / spare laptops / Docker-free setups |
| **Remote Box Pool** (`remote`) | Host `1C/512M` + Box `2C/4G+` | Full Container Box parity across 1+ remote `boxd` / Instabox nodes over LAN / Tailcat (**30-min idle auto-suspend**) | Low-cost VPS Host + beefy workstation / multi-tenant |
| **No-Box** (`none`) | `1C/512M` · rec `1C/1G` | Server-side cloud exec disabled; paired RokBot Desktop still runs authorized local tools | Ultra-light VPS / pure AI chat, voice & Canvas |

> **Live Environment Adaptation:** Bot system prompts and exposed toolsets adapt dynamically in real time whenever you switch deployment modes or migrate from a legacy Host.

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
| **Desktop Quick Ask & Live Vision** | **Point & Chat**, **Floating Bot**, **Live Screen-Vision CallBar** & **Shared Browser** | Point & Chat & CallBar | Web / Desktop | Desktop chat | CLI / 3rd-party apps |
| **Voice, Canvas & Vector PDF** | Realtime voice, **Canvas Pin Annotations**, **7-Mode Visual Routines**, **in-process VMPrint PDF** & optional **Oasis** | Native voice, Canvas annotations, cloud export | Pluggable TTS/STT, Artifacts, MD export | Multimodal voice, GenUI, standard browser | Via chat channels / plugins / scripts |
| **Plugins & Event Triggers** | **Plugin Platform v2** — hot-reload, built-in override, Bot-wake triggers & `agy-remote` RPC | Proprietary integrations | MCP & app connectors | MCP, Composio & AG-UI | 20+ messaging channels & skills |
| **Remote Access & OTA** | **Tailcat + QR pairing** & **`RBDELTA1` delta OTA** (Cloudflare CDN) | Vendor-hosted & managed | User-configured / standard releases | User-configured / standard releases | User-configured / manual pull |
| **Pricing & License** | Free self-host (`AGPL-3.0-or-later + No Claude`) / Commercial available | Paid subscription (Proprietary) | Free self-host / Cloud `$15–$199+/mo` (Apache-2.0) | Free core / Cloud `~$5/mo+` (MIT) | Free self-host (Open source) |

---

## Benchmarks

Objective, reproducible measurements from `@rokbot/host`'s built-in benchmark harnesses (`origin/main` `5b5e829f`, `2026-12-30`; `pnpm bench:host`, `pnpm bench:arch` & `pnpm bench:competitor`):

### Deterministic Host Protocol & Invariant Regression Gate (`bench:host`, 62 Cases)

> **Scope note:** `bench:host` is a **deterministic protocol & invariant regression gate** — its loopback mock TTFT and estimated KV hit measure Host overhead and prefix continuity, *not* real LLM quality or end-user latency. Pure in-process cases exclude `null` latency instead of applying a synthetic `60` penalty.

| Metric | Result | Highlights |
| :--- | :---: | :--- |
| **Overall Score & Pass Rate** | **`89.44 / 100`** · **`62 / 62`** | `100.0%` pass rate · **`P0 = 0, P1 = 0`** across all 5 dimensions |
| **Cross-Turn KV Continuity** | **`96.6%` `warmAppendRatio`** | `225/233` warm appends · **`96.0%` estimated avg KV hit** (`long-context-100k-cache-cliff` at `maxPromptTokens=23,383`: `93.3`, `99.6%` follow-up hit, `0/0/0` breaks; `memory-retrieval-quality-recall`: `91.4`, `11` paired tool calls) |
| **TTFT & Host Overhead (Mock Loopback)** | **`71 ms` P50 TTFT** · **`11 ms` / `27 ms` P50/P95** | Host overhead measured over deterministic loopback mock |
| **5-Dimension Breakdown** | Task `90.05` (`13/13`) · Resp `90.95` (`9/9`) · KV `83.33` (`13/13`) | Product Polish `93.70` (`8/8`) · Reliability & Security `89.68` (`19/19`) |
| **Architecture & Memory Check (`bench:arch`)** | **`0` / `0` cyclic SCCs** | `0` static / `0` dynamic cyclic SCCs · 5-connection WAL contention `p50=0.012ms` · 100-turn long-lived memory `Δ 1.06 MiB` |

### 5-Way Multi-Run Competitor Comparison (`bench:competitor`, `full11`, `--runs 3`, `PARITY=MATCH`)

Head-to-head across 11 coding, refactoring, search, safety & multi-turn tasks under the same model, same gateway endpoint, and same execution flags (`PARITY=MATCH (MIXED_API_FORMATS: anthropic, openai, openai-responses)`, `--runs 3`, `--warmup`, `--schedule interleaved`, `--concurrency 5`, `--timeout-ms 120000`, `2026-12-30`):

> **Full disclosure:** RokBot ran with `--rokbot-single-host`, production-default `streamingReplies: false`, and scoped file tools (`10` allowed tools, shell denied; the independent verifier runs tests for all runners). Hidden `tool-progress` pings are excluded from user-facing `First ms`. `Post-Init First` subtracts `cliInitMs` for CLIs (Host boot excluded for RokBot). `Ref. USD` applies one shared illustrative Standard API rate card uniformly across all 5 runners (`$8` uncached in / `$0.40` cached read / `$10` write / `$40` output per 1M tokens, adding `reasoningTokens` to output for OpenCode; Claude's self-reported 0.5× table is `$1.201` total after cumulative resume-cost diffing). `Duplicates` counts repeated identical tool calls uniformly across all 5 runners.

| Runner | API Format | Pass | Pass Med. Wall *(per-sweep p50 / IQR; total)* | E2E First / Post-Init / TTFT | Input / Sweep *(total)* | KV Hit Med. *(warm `fkv`)* | Output | Ref. USD / Sweep *(total · per pass)* | Duplicates |
| :--- | :---: | :---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: |
| **RokBot** | `openai` | **33/33** *(100.0%)* | **15.1s** *(179.9s IQR 2.9s; 536.6s)* | **3.64s** / 2.97s / 6.19s | **299,190** *(914,173)* | 86.44% *(95.68% warm)* | 10,225 | **$0.562** *($1.709 · **$0.0518/pass**)* | **0** |
| **Claude Code** | `anthropic` | 32/33 *(97.0%, 1 fail)* | 27.7s *(309.8s IQR 13.7s; 912.2s)* | 4.58s / 4.20s / **4.58s** | 399,628 *(1,197,211)* | **94.70%** *(88.98% pooled; 94.40% warm)* | 22,994 | $0.634 *($2.401 · $0.0750/pass)* | **0** |
| **Codex CLI** | `openai-responses` | **33/33** *(100.0%)* | 24.4s *(307.8s IQR 10.4s; 918.9s)* | 6.26s / 4.36s / 6.09s | 787,534 *(2,347,490)* | 80.02% | 13,746 | $1.705 *($5.015 · $0.1520/pass)* | **0** |
| **OpenCode** | `openai` | **33/33** *(100.0%)* | 59.6s *(496.2s IQR 77.9s; 1,515.2s)* | 7.70s / **2.12s** / 7.64s | 544,473 *(1,653,467)* | 80.98% *(96.58% warm)* | 17,120 | $1.266 *($3.768 · $0.1142/pass)* | 7 |
| **Oh My Pi (`omp`)** | `openai` | 17/33 *(51.5%, 16 TO)* | 33.6s *(795.7s IQR 41.2s; 2,467.9s)* | 12.24s / 11.55s / 12.39s | 783,174 *(2,340,908)* | 80.72% *(96.74% warm)* | 21,806 | $1.745 *($5.257 · $0.3092/pass)* | 2 |

- **Takeaways:** On uniform `Ref. USD`, RokBot is **28.8% cheaper than Claude** (`$1.709` vs `$2.401`), **65.9% cheaper than Codex**, and **54.7% cheaper than OpenCode**, while ranking fastest and lowest-input on 10/11 scenarios. Claude led Chat TTFT (`4.58s` vs `6.19s`) and pooled KV hit (`88.98%` vs `86.56%`). OpenCode's CLI startup accounted for `~73%` of its E2E First (`7.70s` vs `2.12s` Post-Init).

### 5-Way Held-Out Multi-Language Suite (`bench:competitor`, `realworld`, `--runs 2`, `--seed 2026`, `PARITY=MATCH`)

6 seeded tasks (12 attempts per runner): strict TypeScript union migration, Python 3 CSV/Decimal pipeline (3-layer sandboxed verifier), 5-commit Git regression bisect, bilingual Chinese spec checkout fix, async/`AbortSignal` concurrency debugging, and BOM/truncated JSONL stacktrace triage.

| Runner | API Format | Pass | Pass Med. Wall *(per sweep)* | Input / Sweep | Ref. USD Total *(per pass)* | Duplicates |
| :--- | :---: | :---: | ---: | ---: | ---: | :---: |
| **RokBot** | `openai` | **10/12** *(83.3%)* | **23.3s** *(142.9s)* | **157,839** | **$1.057** *(**$0.1057/pass**)* | **0** |
| **Claude Code** | `anthropic` | **10/12** *(83.3%)* | 61.2s *(426.8s)* | 400,911 | $1.986 *($0.1986/pass)* | 9 |
| **OpenCode** | `openai` | **10/12** *(83.3%)* | 80.4s *(468.1s)* | 319,936 | $1.917 *($0.1917/pass)* | 2 |
| **Codex CLI** | `openai-responses` | 8/12 *(66.7%)* | 39.4s *(237.6s)* | 425,098 | $2.092 *($0.2615/pass)* | **0** |
| **Oh My Pi (`omp`)** | `openai` | 4/12 *(33.3%, 8 TO)* | 76.7s *(754.7s)* | 515,490 | $2.497 *($0.6242/pass)* | **0** |

- All 5 runners scored `0/2` on `rw-noisy-stacktrace-recovery` (`TRIAGE_MISMATCH` on unseen stacktrace parsing formats). On the remaining 5 multi-language tasks, RokBot passed **`10/10`**, ranked fastest and lowest-input on all 5, and cost **46.8% less** than Claude (`Ref. USD`).
- **Historical parity note (uniform fast-tier model, `full11`, `PARITY=MATCH`):** All 5 runners passed `11/11`; RokBot led on TTFT (**`7,693 ms`** vs `8,227–40,938 ms`) at **`$0.0437` Ref. USD (`$0.00398/pass`)** vs Codex `$0.0598` (`$0.00544/pass`), OpenCode `$0.0478` (`$0.00435/pass`), Claude `$0.0444` (`$0.00403/pass`), and `omp` `$0.0236` (`$0.00214/pass`).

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
# Prebuilt multi-arch images from GHCR (fastest, recommended)
cd box && docker compose pull && docker compose up -d

# Or build Host & Box locally from source (no manual pnpm build required)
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

## Community & Friends

- **RokBot QQ Community Group (Chinese)**: **`750656288`** · [Click to join](https://qun.qq.com/universal-share/share?ac=1&authKey=gORH354lqrMiX3k04g8qfJKAcWpikn%2Bn%2BFC2gFXSgbvjV2QpYHlCqdU%2F%2F7KKCPKi&busi_data=eyJncm91cENvZGUiOiI3NTA2NTYyODgiLCJ0b2tlbiI6IlQrSjYzME85UnM1THFvNDYwUWdqdnRwMUpoNjJiUjJwUkRLcUFzd1dQRlFndWpoNGNyQU9mc2dKb3R1YTZub0kiLCJ1aW4iOiI5NTEwNDI5MDUifQ%3D%3D&data=gfg-oBITsknPF-YGFRgYXqLusdSEzBcz82-x0usZYd87aXQUHN5MlGAuhy5Hknqk59wKpgzCjjygwwZsPLtpQA&svctype=4&tempid=h5_group_info) — Feel free to ask questions, get deployment help, or share feedback
- [**LINUX DO**](https://linux.do) — A vibrant developer & open-source tech community
