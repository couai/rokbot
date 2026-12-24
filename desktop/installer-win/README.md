# RokBot Windows Installer (`rokbot-setup.exe`)

Cleanroom, zero-dependency Go per-user Windows installer and uninstaller for the RokBot desktop app (`dev.rokbot.app`, publisher `RokBot Contributors`, Apache-2.0).

## Features

- **Per-user installation** into `%LOCALAPPDATA%\Programs\RokBot` (no UAC elevation required).
- **Atomic staging + rollback**: extracts to a sibling `.RokBot.staging-*` directory, stops running `RokBot.exe` instances in the target directory, backs up any existing installation, promotes the staged directory, and rolls back automatically on failure.
- **Windows integration**:
  - `HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\dev.rokbot.app` (`DisplayName`, `DisplayVersion`, `Publisher`, `InstallLocation`, `UninstallString`, `QuietUninstallString`, `DisplayIcon`, `EstimatedSize`, `NoModify`, `NoRepair`).
  - `HKCU\Software\Classes\rokbot-local` URL protocol registration (`"RokBot.exe" "%1"`).
  - Start Menu and optional Desktop `.lnk` shortcuts.
- **Self-relocating uninstaller**: copies itself to `%TEMP%` before deleting the install directory, shortcuts, and registry keys.
- **Safe payload extraction**: rejects zip-slip paths, symlinks, Windows reserved device names, duplicate entries, and oversized/zip-bomb payloads.

## Layout

- `cmd/rokbot-setup`: installer/uninstaller entrypoint.
- `cmd/make-payload`: packs electron-builder's `win-unpacked` directory into `internal/payload/payload/app.zip`.
- `internal/payload`: embedded or `--payload` zip reader and zip-slip safe extractor.
- `internal/install`: staging, backup/rollback, running-app stop hook.
- `internal/shortcut`: Start Menu / Desktop `.lnk` manager.
- `internal/registry`: HKCU uninstall and `rokbot-local` protocol registration via `advapi32.dll` (`//go:build windows`).
- `internal/uninstall`: `%TEMP%` self-relocation and cleanup.

## Building a Payload (`make-payload`)

1. Produce the unpacked Electron directory with `electron-builder` (e.g. `desktop/dist/win-unpacked` containing `RokBot.exe`, `resources/`, locales, etc.).
2. Pack it into `internal/payload/payload/app.zip` (which is git-ignored and embedded via `//go:embed payload/*`):

```sh
go run ./cmd/make-payload \
  -src ../dist/win-unpacked \
  -version 1.0.0 \
  -out internal/payload/payload/app.zip
```

Alternatively, omit `app.zip` to build a thin setup binary and pass `--payload path/to/app.zip` at install time.

## Building the Windows Installer

Cross-compile from macOS or Linux (no CGO or external dependencies required):

```sh
GOOS=windows GOARCH=amd64 go build \
  -trimpath \
  -ldflags "-s -w -X main.Version=1.0.0" \
  -o dist/rokbot-setup.exe \
  ./cmd/rokbot-setup
```

## CLI Flags

- `--silent`: suppress stdout progress messages.
- `--dir <path>`: override the install/uninstall directory (default `%LOCALAPPDATA%\Programs\RokBot`).
- `--no-desktop-shortcut`: create only the Start Menu shortcut.
- `--launch`: start `RokBot.exe` after a successful install.
- `--uninstall`: remove files, shortcuts, and HKCU registry entries.
- `--payload <zip>`: read the app payload from a zip file instead of the embedded payload.
- `--version`: print the installer version and exit.

## Testing

All unit tests run on macOS, Linux, and Windows using in-memory fakes and `t.TempDir()`:

```sh
go vet ./...
GOOS=windows GOARCH=amd64 go vet ./...
go test -v ./...
```
