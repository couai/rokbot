# 全端客户端构建与签名指南 (Clients)

## Web UI (`@rokbot/web-ui`)

```bash
pnpm --filter @rokbot/web-ui dev      # 本地开发服务器
pnpm --filter @rokbot/web-ui build    # 类型检查 + Vite 生产构建 -> packages/web-ui/dist
pnpm --filter @rokbot/web-ui test     # 运行 Vitest 单元测试
```

## 桌面端 (`@rokbot/desktop`)

基于 Electron，自动复用 `packages/web-ui/dist`：

```bash
pnpm --filter @rokbot/desktop build   # 编译主进程/预加载脚本并拷贝 web-dist
pnpm --filter @rokbot/desktop test    # 运行桌面端单元测试
```

如需打包 macOS 的 `rokbot-tailcat` sidecar，可通过环境变量指定路径：

```bash
ROKBOT_TAILCAT_BIN=/path/to/rokbot-tailcat pnpm --filter @rokbot/desktop build
```

## Android (`android`)

环境要求：JDK 17、Android SDK 36。

```bash
cd android
./gradlew :app:testDebugUnitTest   # 运行单元测试
./gradlew :app:assembleRelease     # 生成 R8 压缩后的未签名 APK
```

使用 `~/.rokbot-local/android-signing.json` 进行 V1/V2/V3 签名后，可配合 `scripts/publish-cf-release.mjs` 生成 `RBDELTA1` 增量补丁并发布至 Cloudflare R2：

```bash
node scripts/publish-cf-release.mjs \
  --apk dist/RokBot-android-v0.1.45-release-signed.apk \
  --baseline-dir dist \
  --max-baselines 5 \
  --notes "Release notes here"
```

## iOS (`ios`)

- 核心库位于 `ios/Sources/RokBotCore`，应用视图位于 `ios/App/Sources`。
- 使用 Xcode 打开工程并配置自己的 Apple Developer Team 进行真机签名与调试。
- 运行核心单元测试：

```bash
cd ios
swift test
```

## Linux 桌面端 (`desktop/scripts/build-linux.sh`)

```bash
bash desktop/scripts/build-linux.sh --arch x64     # 生成 AppImage 与 .deb -> dist/
bash desktop/scripts/build-linux.sh --arch arm64
```

## GitHub Actions 多端完整安装包发版 (`.github/workflows/release.yml`)

推送任意 `v*` 标签或手动触发 `workflow_dispatch`，即可并行构建并向 **GitHub Releases** 上传**各平台完整安装包与 `SHA256SUMS.txt`**：

- **macOS (`arm64` / `x64`)**：`.dmg` + `.zip`
- **Windows (`x64`)**：`*-setup.exe` 安装向导 + 便携 `.zip` + `app.asar.gz`
- **Linux (`x64` / `arm64`)**：`.AppImage` + `.deb`
- **Android**：`.apk`（有密钥时签名，否则附未签名 Release APK 与 Debug APK）
- **iOS**：`.ipa`（有密钥时签名，否则附未签名 IPA）
- **Web & Host**：`rokbot-web-*.tar.gz`、`rokbot-host-*.tar.gz`、`rokbot-box-*.tar.gz`

### 可选签名与 CDN 发布 Secrets

未配置签名 Secrets 时工作流仍会正常构建并上传未签名/调试包；配置后自动启用正式签名与公证：

| Secret | 用途 |
| :--- | :--- |
| `APPLE_CERTIFICATE` / `APPLE_CERTIFICATE_PASSWORD` | macOS Developer ID 证书（Base64 `.p12` 与密码） |
| `APPLE_API_PRIVATE_KEY` / `APPLE_API_KEY` / `APPLE_API_ISSUER` / `APPLE_TEAM_ID` | macOS 公证与 iOS 自动签名 |
| `WIN_CSC_LINK` / `WIN_CSC_KEY_PASSWORD` | Windows 代码签名证书 |
| `ANDROID_SIGNING_JSON` | Android V1/V2/V3 签名配置 JSON |
| `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` | 在 `workflow_dispatch` 勾选 `publish_cf_r2` 时同步发布至 R2 CDN |
