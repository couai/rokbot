# RokBot Workspace Rules

## iOS TestFlight Versioning
- For iOS TestFlight updates, keep `CFBundleShortVersionString` / `MARKETING_VERSION` unchanged (e.g., `0.2.0`) and **only increment `CFBundleVersion` / `CURRENT_PROJECT_VERSION`** (`56`, `57`, ...) across `ios/App/Info.plist` and `ios/RokBot.xcodeproj/project.pbxproj` (generated from `ios/App/Info.plist` via `ios/scripts/gen_xcodeproj.py`), unless the user explicitly asks to bump the iOS marketing version or submit an App Store release.
- Rationale: Keeping `MARKETING_VERSION` fixed lets new TestFlight builds distribute to `Public Beta` without re-triggering Apple Beta App Review.
- If an iOS marketing version bump *is* explicitly requested and enters `Waiting for Review`, warn the user not to shut down the TestFlight review host/tunnel until the build status becomes `Testing` (`正在测试`).

## GitHub Release Notes & Release Workflow
- Every release MUST include detailed bilingual (`English` + `简体中文`) release notes in the GitHub Release body — never publish boilerplate-only release notes.
- Required structure: a **Component Versions** table (`Host`, `Cloud Box`, `Desktop`, `Web UI`, `Android` + `versionCode`, `iOS` + `build`) followed by per-platform sections (`Desktop & Web`, `Host & Cloud Box`, `Android`, `iOS`) split into **New & Improved / 新增与优化** and **Fixes / 问题修复** with concrete user-facing changes and PR numbers.
- Commit `docs/releases/<tag>.en.md` and `docs/releases/<tag>.zh.md` alongside the version bump commit BEFORE pushing the tag so `.github/workflows/release.yml` picks them up automatically (and verify the published GitHub Release body afterwards).
- Hybrid release architecture: pushing a `v*` tag triggers GitHub Actions (`platforms: non-apple` by default) on `ubuntu-latest` and `windows-latest` to build, sign (Android via `ANDROID_SIGNING_JSON`), and publish Web/Host/Box, Tailcat, Windows, Linux, and Android to GitHub Release + Cloudflare R2 (`CLOUDFLARE_ACCOUNT_ID` + `CLOUDFLARE_API_TOKEN`); `macOS` and `iOS` are built/signed locally on macOS (avoiding `macos-15` runner scarcity and keeping Apple keys local) and merged into the same GitHub Release and R2 channel.
- `scripts/publish-cf-release.mjs` skips duplicate `latest/*` R2 uploads by default (served dynamically by `cloudflare/updates-cdn` from `<platform>.json`) and skips already-uploaded immutable `releases/*` / `box/*` objects matching remote byte size (`--upload-latest-copies` and `--force-upload` opt back in).
- Always invoke `scripts/publish-cf-release.mjs` with both `--notes-zh-file` and `--notes-en-file` (extracted from `packages/web-ui/src/lib/changelog.ts` or `docs/releases/<tag>.{zh,en}.md`) so Cloudflare R2 manifests, the landing page, and Host update push notifications match the user's language.
- Keep `packages/web-ui/src/lib/changelog.ts` in sync with `docs/releases/<tag>.{en,zh}.md` and bump `android/app/build.gradle.kts` `versionCode` monotonically whenever bumping Android `versionName`.
- Always build and sign release artifacts from a clean detached worktree (`origin/main`) rather than a dirty working tree, and never print or commit signing keys or tokens.
