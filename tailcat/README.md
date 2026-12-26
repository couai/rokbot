# rokbot-tailcat Helper

Standalone Go P2P tunnel helper for RokBot (Tailcat `serve` and `forward` modes over stdin/stdout JSON).

## Requirements

- Go `>= 1.27.1` (with `GOTOOLCHAIN=auto` enabled if using an older launcher)
- Network access to fetch Go modules (`github.com/tailscale/tailcat`, `tailscale.com`) — or set `GOPROXY`

## Build (Reproducible Static Binaries)

From the `tailcat/` directory:

```bash
# Run unit tests
go test -v ./...

# Linux amd64 (x86_64)
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags="-s -w" -o bin/rokbot-tailcat ./cmd/rokbot-tailcat

# Linux arm64
CGO_ENABLED=0 GOOS=linux GOARCH=arm64 go build -trimpath -ldflags="-s -w" -o bin/rokbot-tailcat ./cmd/rokbot-tailcat

# macOS arm64 (Apple Silicon)
CGO_ENABLED=0 GOOS=darwin GOARCH=arm64 go build -trimpath -ldflags="-s -w" -o bin/rokbot-tailcat ./cmd/rokbot-tailcat

# macOS amd64 (Intel)
CGO_ENABLED=0 GOOS=darwin GOARCH=amd64 go build -trimpath -ldflags="-s -w" -o bin/rokbot-tailcat ./cmd/rokbot-tailcat

# Windows amd64
CGO_ENABLED=0 GOOS=windows GOARCH=amd64 go build -trimpath -ldflags="-s -w" -o bin/rokbot-tailcat.exe ./cmd/rokbot-tailcat
```

## Notes

- Prebuilt release archives (`rokbot-tailcat-<os>-<arch>.tar.gz` / `.zip`) and `SHA256SUMS.txt` are published alongside GitHub Releases.
- The `ghcr.io/hongfaqiu/rokbot-host` Docker image bakes `/usr/local/bin/rokbot-tailcat` directly during image builds.
- If default DERP relay selection fails with `Tailcat relay unavailable` in your network environment, specify a reachable relay such as `tc304a.ipn.dev` (via `rokbot tailcat config --relay tc304a.ipn.dev` or in Admin Console → Devices → Tailcat P2P).
- Local build outputs under `tailcat/bin/` are gitignored.
