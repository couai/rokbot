# `@rokbot/host`

Self-hosted RokBot Host runtime built with Node.js, TypeScript, and SQLite.

Implements `spec/API_CONTRACT.md`, uses `@rokbot/protocol`, and integrates with `boxd` (`rokbot-box/v1`).

## Commands

```bash
# From repository root
pnpm --filter @rokbot/host build
pnpm --filter @rokbot/host test
```

## HarmonyOS NEXT

Sign in to the HarmonyOS client with a Host username and password. Clients sending
`platform: "harmonyos"` or `clientKind: "harmonyos"` are stored with native
`harmonyos` device identity, treated as mobile clients, blocked from `/local/exec/*`,
and require `adminTrusted` (password sign-in) for admin accounts.

Scan the address QR code in the admin console to fill in the Host address. In
**Devices & Sessions**, configure a Huawei AGC service account for offline
notifications. In **Updates & Releases**, upload a signed `.hap` or `.app` to
serve it through the Host's authenticated HarmonyOS update feed.

## License

[GNU AGPL-3.0-or-later + No Claude Exclusion Rider](../../LICENSE) (`LicenseRef-AGPL-3.0-or-later-NoClaude`). Free to self-host and modify under network-copyleft terms (including the No Claude Exclusion Rider). Separate commercial licenses are available.
