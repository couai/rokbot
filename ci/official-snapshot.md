# 官方通道观测记录（`ci/official-snapshot.json` 的依据）

这份文件记录 `ci/official-snapshot.json` 里每个数字是怎么来的：哪天、用什么命令、实测出什么。
它只是观测，不是构建钉死值。补丁真正接受的版本在 `*/patchers/desktop/supported.json` 与 `*/recipes/`，
由 `node ci/check-inputs.mjs` 校验；`node --test ci/official-snapshot.test.mjs`
会核对这份快照的 `supported` 字段与各 pin 一致，防止两边再次各说各话。

## 观测方式

```sh
node ci/official-channels.mjs --online --phase planning   # 只查通道、不下载
# 下面四段是人工核对：真下载 1.4.0 的四个包，实测 archive / asar / preload 的 SHA-256
```

## 实测摘要（1.11.1，buildId `67ecf8b…`，2026-12-12）

下载时间 2026-12-12（机器时区 UTC+8），`downloads.cursor.com` 直连。
桌面四端与 Web 前端已升级支持 `1.11.1`（Windows / macOS 已保留 `1.7.0` 回退配方）。

| 通道 | archive 字节 | archive SHA-256 | app.asar SHA-256 | preload SHA-256 |
| --- | --- | --- | --- | --- |
| Windows x64 | 130859272 | `f828e9046dfb9bc29e52d33644f4fd6925d104567a8373722fe3046e3dc4675e` | `8d035deba58475aa7f53840948f7d42457ea474998819197059b64b9bf938731` | `110f214629dfb802a799c42198bf346c0d2033bf7f964eae2127ce1e8e06eee7` |
| macOS arm64 | 165453578 | `b9f6587275f23a8626d1e55325296aaf1012a72fbaec06e96c36b97e321c8779` | `e586af806d749e131851832ea76639124a7a3e2445aaf7c25507cfbe62c53a14` | 同上 |
| Linux x64 | 120727012 | `006c9de2975afadd68fefec6a7a108a9304c50566786d327526f60639c8aaf83` | `3bdba267e4fe2c19531f0b6901a133d4efd3e1d3006382565818832811397c3b` | 同上 |
| Linux arm64 | 116757348 | `12a474242bb3ff56cec3846a98f41d7c803e02b7d363cfc53fd204a224a133e1` | `793789d97e1afe42ef6567605f5050d0e695e6e5cb15fec32c41f296ab14e047` | 同上 |

- Windows 程序包 `app-64.7z`：129934254 字节，`3cdfe392d39920598b32ea69cf7f489fa833241fc641845c56bdf4543b7e7795`。
- macOS `Electron Framework`：`00bf30058195930313876a5ef1840fd0ce4741df16b559eda0413ca6d066ec48`。
- `preload-vnc.cjs` SHA-256：`b886a3f2750f9a14696c462fffe319823c48fdc91e912ca674212b305e6bd41e`。

## 实测摘要（1.4.0，buildId `8ef34a3…`）

下载时间 2026-12-02（机器时区 UTC+8），`downloads.cursor.com` 直连。
官方没有发布任何 archive 的 SHA-256（`publishedArchiveSha256 = null`），全部摘要都是本仓库实测。

| 通道 | archive 字节 | archive SHA-256 | app.asar SHA-256 | preload SHA-256 |
| --- | --- | --- | --- | --- |
| Windows x64 | 128984176 | `985ea82eb14288056ce7327915c303a04248c2ec4fcd37384842059fbc7d7025` | `3d36ebff23174ac00e51a8fcd07c48198ad8d02f3a8401e9da46af1fe4569233` | `512614730e59bc0f8c77a6a6d4b0bd7335a53c8aa1bc787993b50018f1d031c8` |
| macOS arm64 | 162038597 | `d7af5753f25e784e97f686da7e3f9e4565d6a5384123275574d093c2cd94757b` | `3a8cb0ce1f879b5e9da3f258f9387bbd3814ab25413731a709afe5f7fb63c8c0` | 同上 |
| Linux x64 | 118756544 | `253f95993d4892ed3fe02a883dd45b130b7b0bdf51e852061d30970b10cd5046` | `2dcbe151245f4a968483846cd2aa9db42c7ea163099c1d979e91235d735bf6d5` | 同上 |
| Linux arm64 | 114786620 | `37b1a0d6a2b4dadc0c0a85457fd9f1dbb61f73d08fa83613dc981fe15f46b761` | `5977a172edf50a5995541f482988d297b98cf8e87dffb2df8a292fe2534a3bdf` | 同上 |

- Windows 程序包 `app-64.7z`：128059194 字节，`012f214cc4eec5fef42671b51690731851a980b480a0369484871977f80834e3`。
- macOS `Electron Framework`：`5e463f7704b50899e4a9d651a5a96acbfe1ca7fc5e57fb685ef29283bffde0e8`。
- 四个包里的 `app.asar` 内 `package.json` 都是 `version: 1.4.0`、`name: sand`，与 `8ef34a3…` 一致。
- 四个包的 `preload.cjs` 与 `preload-vnc.cjs` 摘要相同（`51261473…` / `681f549c…`），即 preload 跨平台统一构建。

## 为什么 `patchStatus` 全是 `not-supported`

`ci/desktop-source-audit.mjs` 把当前 1.3.0 的补丁锚点逐条对到 1.4.0 的原文件上，结果：

- 主进程 4 个文件（`main-app.cjs`、`main-core.cjs`、`local-exec-daemon/main.cjs`、`node-agent-coordinator/main.cjs`）全部**变了**：
  压缩后的变量名整体重排（例如 `local-browser` 里 `var Wxt=y(Dy())…` 已不存在），`requestPasskey/requestPin/updatePasskey/finishPasskey`
  从 `main-app.cjs` 消失、`activateLocale` 从 `main-core.cjs` 消失——共用的本地客户端靠导出这些符号，必须重新定位。
- 渲染层 11 个目标 chunk 全部**换了文件名**（内容哈希变了），并且 1.4.0 新增了 `index.eager-platform-*.js`，
  把原来在 `index.eager-app` 里的平台相关代码拆了出去；按内容给 85 条渲染锚点打分，只有 2 条还在原位。
- preload 接口净增 73 个方法（543 → 607），移除 9 个低风险方法（Obsidian 库、若干实验曝光日志、`setPickHue`），
  项目 bridge 依赖的命名空间都还在，属于**向前兼容的增量**，不是阻塞点。

结论：1.4.0 是一次接近重写的界面/主进程重构，不是改几个锚点就能过的版本。按 `docs/ARCHITECTURE.md#capacity-evidence`
「支持新的官方版本」流程，需要重新定位 ~85 条渲染锚点 + 4 个主进程文件 + 4 个 target 的 chunk 名单，
属于多天工作量，本轮只在快照里如实标注 `not-supported`，等排期。

## iOS

App Store 当前为 **1.29.0**（2026-12-01T12:25:42Z，trackId 6794501026），pin 仍是 1.27.0（build 29519）。
商店查询不公开 build 号，故 `build` 记为 `0` 哨兵、`buildKnown: false`。1.28.0 是本轮之前观测到的版本，
已被 1.29.0 取代，不再单独记录。iOS 补丁需要真机解密 IPA 才能制作，见 `ios/README.md`，本轮不做。

## Host / Android

- Host pin `f998b54`（`0dbf8bbb…bf55`），与官方 `sand-host-bundle` manifest 同步；
  box 镜像 `manifestDigest 4a791441…f35db`、`configDigest 3b245e26…cfefa`。
- Android pin `1.31.0`（build `3590`），实测安装包 `inputs/android/grok-bot-1.31.0.xapk`（145,676,737 字节，SHA-256 `f9e445cfe79d789cced9a8e6dc9936cb05b2242d508368c7149ffed3aed82190`）。
