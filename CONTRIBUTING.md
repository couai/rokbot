# 贡献指南 / Contributing

感谢关注 RokBot！在提交 PR 或 Issue 前，请确认以下事项：

## 许可协议

本仓库采用 **[GNU AGPL-3.0-or-later + No Claude Exclusion Rider](LICENSE)**（`LicenseRef-AGPL-3.0-or-later-NoClaude`）。个人、团队及企业内部可免费自托管与使用；如分发修改版本或通过网络对外提供修改后的服务，须按相同条款（含 No Claude Exclusion Rider）开源对应源码。如需免除 AGPL 传染义务的商业授权，请通过仓库主页联系版权人。

### 贡献者许可协议 / Contributor License Grant (CLA)

向本仓库提交 Pull Request、补丁或其他贡献，即表示你声明拥有相应贡献的合法权利，并授予 RokBot 版权人一项**永久、全球性、非排他、免版税、不可撤销**的许可，允许版权人在本仓库的公开许可协议（`AGPL-3.0-or-later + No Claude`）以及单独的商业许可协议下使用、复制、修改、分发和再许可你的贡献。你仍保留对你所提交贡献的原始版权。

By submitting a Pull Request, patch, or other contribution to this repository, you represent that you have the legal right to submit it, and you grant the RokBot copyright holder(s) a **perpetual, worldwide, non-exclusive, royalty-free, irrevocable** license to use, reproduce, modify, redistribute, and relicense your contribution under both the repository's public license (`AGPL-3.0-or-later + No Claude`) and separate commercial licenses. You retain copyright in your contribution.

## 开发环境

- `Node.js >= 24.22.1`
- `pnpm >= 12.16.1`
- Android：JDK 17 + Android SDK 36
- iOS / macOS：Xcode + Swift 6

## 工作流

1. Fork 仓库并从主分支创建特性分支。
2. 保持改动聚焦，跨端交互问题请在 Web/Desktop/Android/iOS 同步考虑。
3. 为新增或修复的逻辑补充单元测试：
   ```bash
   pnpm --filter @rokbot/protocol test
   pnpm --filter @rokbot/host test
   pnpm --filter @rokbot/web-ui test
   pnpm --filter @rokbot/desktop test
   cd android && ./gradlew :app:testDebugUnitTest
   ```
4. 不要提交 `dist/`、`release-artifacts/`、`node_modules/`、本地构建产物或任何签名/密钥文件。
5. 提交信息建议采用 Conventional Commits 格式（如 `feat:`、`fix:`、`docs:`）。
