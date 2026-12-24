# rokbot CLI & Terminal GUI (TUI)

Self-hosting CLI, full-screen interactive terminal GUI, and external Tailcat P2P manager for **RokBot**. Zero runtime dependencies (Node.js >= 20).

## Quick Start

```bash
# Launch interactive Terminal GUI (TUI) without global install
npx rokbot

# Or install globally
npm i -g rokbot
rokbot              # Opens full-screen TUI in interactive terminals
rokbot ui           # Explicitly open TUI (supports --url http://127.0.0.1:18990)
```

## Highlights

- **Full-Screen Terminal GUI (`rokbot` / `rokbot ui`)**: 8 interactive panels covering Dashboard, Init Wizard, Models & Routing (incl. 12 fallbacks), Per-Bot Models & Fallbacks, Box Runtime & Image Updates, External Tailcat P2P Control (with in-terminal Unicode QR!), Voice & Media, and Cloud Updates / Logs / Devices / Doctor.
- **Zero-Clone Init (`rokbot init`)**: Supports `native` (auto-downloads & SHA-256 verifies `@rokbot/host` from `https://updates.rokbot.cosfoc.com/host.json`), `docker` (Compose stack with optional `/var/run/docker.sock` & `/tailcat-public` mounts), and `source`.
- **External Tailcat Management (`rokbot tailcat`)**: Run `rokbot-tailcat` directly on the macOS/Linux host (launchd / systemd user service / detached daemon) with `public/` key-free status view for Docker containers, STUN EIM vs Symmetric NAT diagnostics, end-to-end forward probes, in-terminal QR code, identity rotation, and container cutover.

## Common Commands

```bash
rokbot init [--mode native|docker|source] [--port 18990] [--yes] [--start]
rokbot up | down | restart | status [--json] | logs [host|box|tailcat] [-f]
rokbot admin [status|setup|reset|setup-token]
rokbot config [show|model|route|box|network|voice]
rokbot bot [list|create|model|fallbacks|box]
rokbot update [host|box|all] [--check] [--yes]
rokbot tailcat [status|init|install|start|stop|restart|link|qr|probe|nat|config|rotate|cutover|uninstall|logs]
rokbot doctor [--json]
```

## Security

Passwords, API keys, and Tailcat private keys are never accepted as plaintext CLI flags or logged; all credential files are written atomically with mode `0600` inside `0700` directories.
