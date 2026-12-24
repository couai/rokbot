# @rokbot/desktop

Cleanroom Electron + TypeScript desktop shell for macOS, Windows, and Linux (`dev.rokbot.app`).

## Architecture
- `src/main/`:
  - `index.ts`: single-instance lock, `rokbot-local://` protocol handler, `rokbot-app://` UI loader, auth-injecting `rokbot-host://` asset scheme, `rokbot-canvas://` sandboxed canvas scheme, BrowserWindow lifecycle, tray/menu residency.
  - `credential-store.ts`: `safeStorage`-encrypted multi-account credential store (Bearer tokens remain in main).
  - `host-bridge.ts`: `/connect/pair`, `/api/*`, `/local/*`, and main-owned `/events` + `/notifications/events` SSE with `Last-Event-ID`, 45s silence watchdog, and jittered exponential backoff.
  - `window-state.ts`: window bounds persistence & multi-display clamping.
  - `deep-link.ts`: `rokbot-local://` (+ legacy compat) parser & argv handoff.
  - `local-exec.ts`: local command executor with sensitive-path guard.
  - `plugin-sdk.ts`: cleanroom RokBot v1 plugin loader & tool namespacing.
  - `codex-bridge.ts`: optional Codex CLI probe (`ROKBOT_CODEX_PATH` or `PATH`).
  - `tailcat.ts`: optional Tailcat sidecar manager (`ROKBOT_TAILCAT_BIN`, skipped if absent).
  - `sound-assets.ts` & `updater.ts`: 5 notification WAVs from `@rokbot/design-tokens` and `/local/updates/:platform.json` manifest check.
- `src/preload/index.ts`: exposes only `window.rokbot` (`RokBotDesktopBridge` v1).
- `electron-builder.yml`: macOS `dmg` (`arm64`, `x64`), Windows `nsis` + `portable` (`x64`), Linux `AppImage` + `deb` (`x64`, `arm64`).
- `installer-win/`: cleanroom Go per-user Windows installer (`dev.rokbot/installer-win`).

## Commands
```bash
pnpm --filter @rokbot/desktop test
pnpm --filter @rokbot/desktop build
pnpm --filter @rokbot/desktop smoke
```

Dev overrides:
- `ROKBOT_WEB_URL`: load dev web UI from an HTTP(S) URL (e.g. Vite dev server) instead of `rokbot-app://`.
- `ROKBOT_WEB_DIST`: load static web UI dist from a custom directory.
- `ROKBOT_TAILCAT_BIN` / `ROKBOT_CODEX_PATH` / `ROKBOT_UPDATE_MANIFEST_URL`: optional binary/manifest overrides.
