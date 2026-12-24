# 安全政策 / Security Policy

## 报告安全漏洞 / Reporting a Vulnerability

如果你在 RokBot 中发现安全漏洞（包括认证绕过、跨租户越权、路径穿越、命令注入、XSS 或密钥泄露等），请**不要**公开提交 Issue，请通过仓库的私密安全通道（GitHub Security Advisories）报告，或私信联系仓库维护者。

报告时请尽量包含：
- 受影响的版本、组件（Host / Box / Web / Desktop / Android / iOS）
- 复现步骤或最小 PoC
- 潜在影响评估

## 安全设计原则

- 所有客户端与 Host 通信均基于 Bearer Token（原生端）或 HttpOnly Cookie + CSRF 来源校验（Web 端）。
- 多用户租户隔离：Bot、记忆、文件、画布与用量数据均按 `userId` 严格鉴权。
- 沙箱隔离：所有代码执行与桌面 GUI 操作运行于独立 `box` 容器与受限文件系统根目录内。
- 签名与校验：Android APK 与桌面安装包使用正式签名，增量补丁（`RBDELTA1`）应用前强制校验 SHA-256 哈希。
- 严禁在仓库中提交私钥、`.env`、签名证书或真实用户数据。

## 支持版本

仅对最新发布的版本及当前主分支提供安全修复。
