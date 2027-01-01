import Foundation

/// Pure Foundation natural-language task formatter shared across:
///  - iOS Dynamic Island & Lock Screen Live Activities
///  - iOS Home Screen Smart Widget
///  - In-app Chat task capsule & Home roster previews
///
/// Sanitizes stale completed ratios (`42/42`), goal round counters (`目标轮次 3/10`),
/// generic labels (`运行脚本`, `bash`), and raw tool IDs even when connected to an older Host.
public enum TaskDescriptionFormatter {
    private static let genericExactLabels: Set<String> = [
        "working", "idle", "running", "active", "in progress", "live", "live step", "processing",
        "处理中", "正在处理", "正在处理中", "正在处理…", "正在处理中…", "进行中", "推进中",
        "任务进行中", "实时执行", "运行中", "推进目标", "working on goal",
        "运行脚本", "在远程电脑运行脚本", "running script",
        "执行命令", "在远程电脑执行命令", "正在运行命令", "正在执行终端命令",
        "running command", "running remote command", "后台命令", "后台处理中",
        "分析与处理数据", "processing data",
        "执行操作", "running action", "shell", "bash", "zsh", "sh", "thinking", "reasoning",
    ]

    /// Bridges non-optional `AgentActiveProgress.open` (which defaults to `0` when omitted by older Hosts
    /// or test fixtures) to Android's `Int?` semantics so `done < total` isn't falsely treated as closed.
    public static func effectiveOpenCount(for progress: AgentActiveProgress?) -> Int? {
        guard let progress else { return nil }
        if progress.open > 0 { return progress.open }
        if progress.total > 0 && progress.done >= progress.total { return 0 }
        if progress.blocked > 0 && progress.done + progress.blocked >= progress.total { return 0 }
        return nil
    }

    /// Returns true only when there is a genuine, unfinished checklist ratio (e.g. 2/5 with open=3).
    /// Rejects stale completed historical counters like `42/42` or `open == 0`.
    public static func hasGenuineOpenTaskRatio(done: Int?, total: Int?, open: Int?) -> Bool {
        guard let total, total > 0 else { return false }
        let safeDone = max(0, done ?? 0)
        guard safeDone < total else { return false }
        if let open, open <= 0 { return false }
        return true
    }

    private static let sshArgFlags: Set<String> = [
        "-b", "-c", "-D", "-E", "-e", "-F", "-I", "-i", "-J", "-L", "-l", "-m",
        "-O", "-o", "-p", "-Q", "-R", "-S", "-W", "-w"
    ]
    private static let sshShortAcronyms: Set<String> = ["mbp", "imac", "mac", "vm", "nas", "ci", "dev", "prod", "gpu", "ssh"]

    public static func looksLikeCommandOrCode(_ raw: String?) -> Bool {
        let trimmed = (raw ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        let startPattern = #"^(?:/(?:usr|bin|opt|var|tmp|home|Users)/\S+|~/\S+|\.{1,2}/\S+|[A-Z_][A-Z0-9_]*=\S+\s+|(?:ssh|scp|rsync|cd|git|pnpm|npm|npx|yarn|bun|bash|sh|zsh|dash|fish|pwsh|powershell|cmd|curl|wget|python3?|node|tsx|ts-node|ruby|perl|go|cargo|swift|xcodebuild|(?:\./)?gradlew|gradle|mvn|docker|kubectl|gh|rg|grep|find|ls|cat|head|tail|sed|awk|jq|mkdir|rm|cp|mv|chmod|chown|touch|sleep|kill|pkill|lsof|ps|env|export|source|eval|sudo|sqlite3|psql|mysql|vitest|pytest|jest|ffmpeg|sips|tar|unzip|zip)(?:\s|$))"#
        let syntaxPattern = #"(?:\s-[A-Za-z](?:\s|$)|\s--[A-Za-z0-9_-]+|&&|\|\||\|[^|]|;\s*\S|\$\(|`[^`]+`|~/|/(?:Users|home|var|tmp)/)"#
        return matches(startPattern, trimmed, caseInsensitive: true) || matches(syntaxPattern, trimmed)
    }

    public static func isSimpleKeepSuffixCommand(_ raw: String?) -> Bool {
        let trimmed = (raw ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        return matches(#"^(?:pnpm|npm|yarn|vitest|pytest|jest|swift|cargo|go|git)\s+(?:test|build|status|diff|log|check|lint)(?:\s+[a-zA-Z0-9_.-]+)?$"#, trimmed, caseInsensitive: true)
    }

    public static func truncateTaskStep(_ text: String, maxChars: Int = 40) -> String {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let scalars = Array(trimmed.unicodeScalars)
        if scalars.count <= maxChars { return trimmed }
        let prefix = String(String.UnicodeScalarView(scalars.prefix(max(1, maxChars))))
        return prefix.trimmingCharacters(in: .whitespaces) + "…"
    }

    public static func extractSshTargetInfo(_ cmd: String) -> (host: String?, innerCmd: String)? {
        let trimmed = cmd.trimmingCharacters(in: .whitespacesAndNewlines)
        guard matches(#"^ssh(?:\s|$)"#, trimmed, caseInsensitive: true) else { return nil }
        guard let tokenRegex = cachedRegex(#"'([^']*)'|"([^"]*)"|(\S+)"#, caseInsensitive: false) else { return nil }
        let nsRange = NSRange(trimmed.startIndex..., in: trimmed)
        let tokens: [String] = tokenRegex.matches(in: trimmed, range: nsRange).compactMap { m in
            for g in 1...3 {
                if let r = Range(m.range(at: g), in: trimmed) {
                    return String(trimmed[r])
                }
            }
            return nil
        }
        guard let first = tokens.first, first.lowercased() == "ssh" else { return nil }
        var idx = 1
        while idx < tokens.count {
            let tok = tokens[idx]
            if tok == "--" {
                idx += 1
                break
            }
            if tok.hasPrefix("-") {
                idx += (sshArgFlags.contains(tok) && idx + 1 < tokens.count) ? 2 : 1
                continue
            }
            break
        }
        let rawHost = idx < tokens.count ? tokens[idx] : ""
        let cleanHost = rawHost.trimmingCharacters(in: .whitespaces).components(separatedBy: "@").last ?? ""
        let formattedHost: String?
        if cleanHost.isEmpty || cleanHost.hasPrefix("-") || matches(#"^\d{1,3}(?:\.\d{1,3}){3}$"#, cleanHost) || cleanHost.contains(":") || cleanHost.count > 32 || !matches(#"^[a-zA-Z0-9._-]+$"#, cleanHost) {
            formattedHost = nil
        } else if sshShortAcronyms.contains(cleanHost.lowercased()) {
            formattedHost = cleanHost.uppercased()
        } else {
            formattedHost = cleanHost
        }
        let inner = idx + 1 < tokens.count ? tokens[(idx + 1)...].joined(separator: " ").trimmingCharacters(in: .whitespaces) : ""
        return (formattedHost, inner)
    }

    public static func inferFriendlyCommandLabel(_ cmd: String, isChinese: Bool) -> String? {
        let trimmed = cmd.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        if let sshInfo = extractSshTargetInfo(trimmed) {
            let innerLower = sshInfo.innerCmd.lowercased()
            let suffixZh = sshInfo.host.map { "（\($0)）" } ?? ""
            let suffixEn = sshInfo.host.map { " (\($0))" } ?? ""
            if matches(#"\b(?:gh\s+(?:run\s+watch|pr\s+checks\b.*--watch)|circleci|buildkite)\b"#, innerLower) {
                return isChinese ? "等待 CI\(suffixZh)" : "Waiting for CI\(suffixEn)"
            }
            if matches(#"\b(?:vitest|pytest|jest|go\s+test|swift\s+test|cargo\s+test|npm\s+test|pnpm\s+test)\b|gradlew.*\btest\b"#, innerLower) {
                return isChinese ? "在远程主机运行测试\(suffixZh)" : "Running remote tests\(suffixEn)"
            }
            if matches(#"\b(?:pnpm\s+build|npm\s+run\s+build|tsc|xcodebuild|gradle|cargo\s+build|vite\s+build|esbuild)\b"#, innerLower) {
                return isChinese ? "在远程主机编译构建\(suffixZh)" : "Building on remote host\(suffixEn)"
            }
            if matches(#"\bgit\b"#, innerLower) {
                return isChinese ? "在远程主机操作代码库\(suffixZh)" : "Running Git on remote host\(suffixEn)"
            }
            if sshInfo.host != nil {
                return isChinese ? "正在远程主机执行命令\(suffixZh)" : "Running remote command\(suffixEn)"
            }
            return isChinese ? "正在远程主机上执行命令" : "Running command on remote host"
        }
        let lower = trimmed.lowercased()
        if matches(#"\b(?:gh\s+(?:run\s+watch|pr\s+checks\b.*--watch))\b"#, lower) {
            return isChinese ? "等待 CI" : "Waiting for CI"
        }
        if matches(#"\b(?:gh\s+(?:run|pr)|circleci|buildkite)\b"#, lower) {
            return isChinese ? "检查 CI 状态" : "Checking CI status"
        }
        if matches(#"\b(?:ego-browser|playwright|puppeteer|chromium|chrome)\b"#, lower) {
            return isChinese ? "正在操作浏览器" : "Using browser"
        }
        if matches(#"\b(?:scp|rsync)\b"#, lower) {
            return isChinese ? "正在同步远程文件" : "Syncing remote files"
        }
        if matches(#"\bsleep\b"#, lower) {
            return isChinese ? "正在等待执行完成" : "Waiting for completion"
        }
        if matches(#"\b(?:vitest|pytest|jest|go\s+test|swift\s+test|cargo\s+test|npm\s+test|pnpm\s+test)\b|gradlew.*\btest\b"#, lower) {
            return isChinese ? "正在运行测试" : "Running tests"
        }
        if matches(#"\b(?:pnpm\s+build|npm\s+run\s+build|tsc|xcodebuild|gradle|cargo\s+build|vite\s+build|esbuild)\b"#, lower) {
            return isChinese ? "正在编译构建" : "Building project"
        }
        if matches(#"\bgit\s+(?:log|diff|show)\b"#, lower) {
            return isChinese ? "正在查阅代码变更" : "Reviewing code changes"
        }
        if matches(#"\bgit\b"#, lower) {
            return isChinese ? "正在操作代码库" : "Working with repository"
        }
        if matches(#"\b(?:cat|head|tail|less)\b"#, lower) {
            return isChinese ? "正在读取文件" : "Reading file"
        }
        if matches(#"\b(?:grep|rg|ripgrep|find|ls)\b"#, lower) {
            return isChinese ? "正在检索文件" : "Searching files"
        }
        if matches(#"\b(?:curl|wget)\b"#, lower) {
            return isChinese ? "正在请求网络接口" : "Calling web API"
        }
        if matches(#"\b(?:sqlite3|psql|mysql)\b"#, lower) {
            return isChinese ? "正在查询数据库" : "Querying database"
        }
        if matches(#"\b(?:python3?|node|tsx|ts-node|ruby|perl)\b"#, lower) {
            return isChinese ? "正在运行脚本" : "Running script"
        }
        if looksLikeCommandOrCode(trimmed) {
            return isChinese ? "正在执行终端命令" : "Running command"
        }
        return nil
    }

    public static func resolveSemanticActivityLabel(toolName: String?, rawStep: String?, isChinese: Bool) -> String? {
        let trimmedStep = (rawStep ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmedStep.isEmpty && looksLikeCommandOrCode(trimmedStep) {
            if let cmdLabel = inferFriendlyCommandLabel(trimmedStep, isChinese: isChinese) {
                return cmdLabel
            }
        }
        let trimmedTool = (toolName ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let candidate = trimmedTool.isEmpty ? trimmedStep : trimmedTool
        guard !candidate.isEmpty else { return nil }
        if let mapped = mapRawToolName(candidate, isChinese: isChinese) {
            return isChinese && !mapped.hasPrefix("正在") ? "正在\(mapped)" : mapped
        }
        let lower = candidate.lowercased()
        if lower == "ssh" || lower.hasPrefix("ssh ") || lower == "scp" || lower == "rsync" {
            return isChinese ? "正在远程主机上执行命令" : "Running command on remote host"
        }
        if lower.contains("shell") || lower.contains("bash") || lower.contains("exec") || lower.contains("terminal") {
            return isChinese ? "正在运行命令" : "Running command"
        }
        return nil
    }

    public static func humanizeTaskStep(_ raw: String?, isChinese: Bool) -> String? {
        let t = (raw ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty else { return nil }
        if isPureStepOrRatio(t) { return nil }
        let cleaned = replaceRegex(#"^(?:第\s*\d+\s*步|step\s*#?\d+)\s*(?:[·•:：\-]\s*)?"#, in: t, with: "", caseInsensitive: true)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleaned.isEmpty, !isPureStepOrRatio(cleaned) else { return nil }
        let lower = cleaned.lowercased()
        if lower == "shell" || lower == "bash" || lower == "run_shell" || lower.hasPrefix("background command") {
            return isChinese ? "正在执行终端命令" : "Running command"
        }
        if lower == "运行脚本" || lower == "在远程电脑运行脚本" || lower == "running script" || lower.hasPrefix("目标轮次") || lower.hasPrefix("goal round") {
            return nil
        }
        if lower == "thinking" || lower == "reasoning" {
            return isChinese ? "正在分析与思考" : "Thinking"
        }
        let parts = splitMiddleDot(cleaned)
        if !parts.isEmpty && parts.allSatisfy({ matches(#"^[a-zA-Z][a-zA-Z0-9_.:-]*$"#, $0) }) {
            if let mapped = parts.reversed().compactMap({ resolveSemanticActivityLabel(toolName: $0, rawStep: nil, isChinese: isChinese) }).first {
                return mapped
            }
            return isChinese ? "正在处理" : "Working"
        }
        if parts.count >= 2 {
            let head = parts.first!
            let tail = parts.dropFirst().joined(separator: " · ")
            if looksLikeCommandOrCode(tail) && !isSimpleKeepSuffixCommand(tail) {
                return inferFriendlyCommandLabel(tail, isChinese: isChinese)
                    ?? humanizeTaskStep(head, isChinese: isChinese)
                    ?? (isChinese ? "正在执行终端命令" : "Running command")
            }
        }
        if looksLikeCommandOrCode(cleaned) {
            return inferFriendlyCommandLabel(cleaned, isChinese: isChinese)
                ?? (isChinese ? "正在执行终端命令" : "Running command")
        }
        return truncateTaskStep(cleaned, maxChars: 40)
    }

    public static func humanizeLiveStepDetail(
        _ rawDetail: String?,
        toolName: String?,
        stepTitle: String?,
        isChinese: Bool
    ) -> String? {
        let detail = (rawDetail ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !detail.isEmpty else { return nil }
        let lowerDet = detail.lowercased()
        if ["bash", "sh", "zsh", "shell"].contains(lowerDet) { return nil }
        if looksLikeCommandOrCode(detail) {
            if let sshInfo = extractSshTargetInfo(detail) {
                let innerLower = sshInfo.innerCmd.lowercased()
                if matches(#"\b(?:gh\s+run|gh\s+pr\s+checks|circleci|buildkite)\b"#, innerLower) {
                    return isChinese ? "等待 CI 检查结果" : "Waiting for CI check"
                }
                if matches(#"\b(?:vitest|pytest|jest|gradlew.*test|pnpm\s+test|npm\s+test|swift\s+test|go\s+test|cargo\s+test)\b"#, innerLower) {
                    return isChinese ? "等待远程测试结果" : "Waiting for remote tests"
                }
                if let host = sshInfo.host {
                    return isChinese ? "等待远程主机 \(host) 返回" : "Waiting for \(host)"
                }
                return isChinese ? "等待远程命令返回" : "Waiting for remote command"
            }
            if matches(#"\b(?:gh\s+(?:run\s+watch|pr\s+checks\b.*--watch))\b"#, lowerDet) {
                return isChinese ? "等待 CI 工作流完成" : "Waiting for CI workflow"
            }
            if matches(#"\b(?:vitest|pytest|jest|go\s+test|swift\s+test|cargo\s+test|npm\s+test|pnpm\s+test)\b|gradlew.*\btest\b"#, lowerDet) {
                return isChinese ? "等待测试结果" : "Waiting for test results"
            }
            if matches(#"\b(?:pnpm\s+build|npm\s+run\s+build|tsc|xcodebuild|gradle|cargo\s+build|vite\s+build|esbuild)\b"#, lowerDet) {
                return isChinese ? "等待编译构建完成" : "Waiting for build"
            }
            if matches(#"\bsleep\b"#, lowerDet) {
                return isChinese ? "等待任务完成" : "Waiting for completion"
            }
            return isChinese ? "等待命令执行返回" : "Waiting for command output"
        }
        func norm(_ s: String) -> String {
            var x = s.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if x.hasPrefix("正在") { x.removeFirst(2) }
            return x.trimmingCharacters(in: CharacterSet(charactersIn: "…."))
        }
        let nTitle = norm(stepTitle ?? "")
        let nDet = norm(detail)
        if nDet.isEmpty || (!nTitle.isEmpty && (nTitle == nDet || nTitle.contains(nDet))) {
            return nil
        }
        return truncateTaskStep(detail, maxChars: 40)
    }

    public static func isGenericOrNoisyTaskLabel(_ raw: String?) -> Bool {
        let trimmed = (raw ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return true }
        let lower = trimmed.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "…."))
        if genericExactLabels.contains(lower) { return true }
        if matches(#"^\d+\s*/\s*\d+$"#, trimmed) { return true }
        if matches(#"^(?:目标轮次|目标|goal\s*round|round|goal)\s*\d+\s*/\s*\d+$"#, trimmed, caseInsensitive: true) { return true }
        if matches(#"^(?:正在推进第\s*\d+\s*[轮步].*|第\s*\d+\s*[轮步].*|working on step\s*\d+.*|step\s*#?\d+|round\s+\d+(?:\s*/\s*\d+)?)$"#, trimmed, caseInsensitive: true) { return true }
        if trimmed.hasPrefix("目标轮次") || lower.hasPrefix("goal round") { return true }
        if matches(#"^(?:/(?:usr/)?bin/)?(?:bash|sh|zsh|dash|fish|python3?|node|tsx|ts-node|ruby|perl)\s+"#, trimmed, caseInsensitive: true) { return true }
        if matches(#"^/(?:usr|bin|opt|var|tmp|home|Users)/"#, trimmed) { return true }
        if looksLikeCommandOrCode(trimmed) { return true }
        if matches(#"^[a-zA-Z][a-zA-Z0-9_.:-]*$"#, trimmed) { return true }
        let parts = splitMiddleDot(trimmed)
        if !parts.isEmpty && parts.allSatisfy({ matches(#"^[a-zA-Z][a-zA-Z0-9_.:-]*$"#, $0) }) { return true }
        return false
    }

    public static func summarizeUserPromptForTask(_ raw: String?, maxLen: Int = 44) -> String? {
        let input = (raw ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !input.isEmpty else { return nil }
        if matches(#"^\s*(?:\[(?:background command finished|system|message from|voice call|automation|reminder|heartbeat|tool|subagent)\b|<system\b)"#, input, caseInsensitive: true) {
            return nil
        }
        if isStatusCheck(input) { return nil }

        var text = input
        text = replaceRegex(#"^\[Forked subagent task[^\]]*\]\s*"#, in: text, with: "", caseInsensitive: true)
        text = replaceRegex(#"<think>[\s\S]*?(?:</think>|$)"#, in: text, with: " ", caseInsensitive: true)
        text = replaceRegex(#"```[\s\S]*?```"#, in: text, with: " ")
        text = replaceRegex(#"!\[[^\]]*\]\([^)]*\)"#, in: text, with: "")
        text = replaceRegex(#"\[([^\]]+)\]\([^)]*\)"#, in: text, with: "$1")
        text = replaceRegex(#"https?://\S+"#, in: text, with: " ", caseInsensitive: true)
        text = replaceRegex(#"`([^`]+)`"#, in: text, with: "$1")
        text = replaceRegex(#"[*_~]+"#, in: text, with: "")
        text = replaceRegex(#"(?m)^\s{0,3}(?:#{1,6}|>|[-*+])\s+"#, in: text, with: "")
        text = text.trimmingCharacters(in: .whitespacesAndNewlines)

        guard let firstLine = text
            .components(separatedBy: .newlines)
            .map({ $0.trimmingCharacters(in: .whitespacesAndNewlines) })
            .first(where: { !$0.isEmpty && !matches(#"^\s*\[(?:system|background command finished|message from)\b"#, $0, caseInsensitive: true) })
        else { return nil }

        text = replaceRegex(#"\s+"#, in: firstLine, with: " ").trimmingCharacters(in: .whitespacesAndNewlines)
        for _ in 0..<2 {
            let next = replaceRegex(#"^(?:round\s+\d+(?:\s*/\s*\d+)?|第\s*\d+\s*[轮步]|step\s*#?\d+|执行命令\s*[:：]|command\s*[:：])\s*(?:[·•:：—\-]\s*)?"#, in: text, with: "", caseInsensitive: true)
                .trimmingCharacters(in: .whitespacesAndNewlines)
            if next == text { break }
            text = next
        }
        if let range = text.range(of: #"^([^。！？!?；;\n]{2,})"#, options: .regularExpression) {
            text = String(text[range]).trimmingCharacters(in: .whitespacesAndNewlines)
        }
        text = replaceRegex(#"^(?:麻烦你?|请)?(?:能不能|可以|能否)?(?:再)?(?:帮我|给我|为我|请你|帮忙|我想让你)\s*"#, in: text, with: "")
        text = replaceRegex(#"^(?:please\s+)?(?:could\s+you\s+|can\s+you\s+)?(?:help\s+me\s+|please\s+)"#, in: text, with: "", caseInsensitive: true)
        text = text.trimmingCharacters(in: CharacterSet(charactersIn: "。！!？?，,;；:： "))

        guard !text.isEmpty else { return nil }
        if matches(#"^(?:你好|您好|在吗|在不在|好的?|嗯+|哦+|啊+|谢谢|多谢|辛苦了?|收到|行|可以|ok|okay|hi|hello|hey|thanks?|thx|got it|sure|yes|no|好的谢谢|没问题|知道了|明白)[。！!？?,.，\s]*$"#, text, caseInsensitive: true) {
            return nil
        }
        if isStatusCheck(text) { return nil }
        if matches(#"^(?:/(?:usr/)?bin/)?(?:bash|sh|zsh|dash|fish|python3?|node|tsx|ts-node|ruby|perl)\s+"#, text, caseInsensitive: true) { return nil }
        if matches(#"^/(?:usr|bin|opt|var|tmp|home|Users)/"#, text) { return nil }
        if matches(#"^[a-zA-Z][a-zA-Z0-9_.:-]*$"#, text) { return nil }
        if genericExactLabels.contains(text.lowercased()) { return nil }

        let cjkCount = text.unicodeScalars.filter { (0x4E00...0x9FFF).contains($0.value) }.count
        if cjkCount > 0 && text.replacingOccurrences(of: " ", with: "").count <= 2 { return nil }
        if cjkCount == 0 && text.count < 4 { return nil }
        return clip(text, maxLen: maxLen)
    }

    public static func cleanNaturalTaskText(
        _ raw: String?,
        isChinese: Bool,
        maxLen: Int = 64,
        allowGenericAction: Bool = false
    ) -> String? {
        var text = (raw ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return nil }
        text = replaceRegex(#"<think>[\s\S]*?(?:</think>|$)"#, in: text, with: " ", caseInsensitive: true)
        text = replaceRegex(#"```[\s\S]*?```"#, in: text, with: " ")
        text = replaceRegex(#"\[([^\]]+)\]\([^)]*\)"#, in: text, with: "$1")
        text = replaceRegex(#"`([^`]+)`"#, in: text, with: "$1")
        text = replaceRegex(#"[*_~]+"#, in: text, with: "")
        text = replaceRegex(#"\s+"#, in: text, with: " ").trimmingCharacters(in: .whitespacesAndNewlines)

        if isPureStepOrRatio(text) { return nil }
        for _ in 0..<3 {
            let next = replaceRegex(#"^(?:round\s+\d+(?:\s*/\s*\d+)?|第\s*\d+\s*[轮步]|step\s*#?\d+|执行命令\s*[:：]|command\s*[:：])\s*(?:[·•:：—\-]\s*)?"#, in: text, with: "", caseInsensitive: true)
                .trimmingCharacters(in: .whitespacesAndNewlines)
            if next == text { break }
            text = next
        }
        if text.isEmpty || isPureStepOrRatio(text) { return nil }

        let lower = text.lowercased()
        if lower == "运行脚本" || lower == "在远程电脑运行脚本" || lower == "running script" {
            text = isChinese ? "分析与处理数据" : "Processing data"
        } else if lower.hasPrefix("运行脚本 · ") || lower.hasPrefix("在远程电脑运行脚本 · ") {
            let tail = text.components(separatedBy: "·").dropFirst().joined(separator: "·").trimmingCharacters(in: .whitespaces)
            if isChinese && !tail.isEmpty && !matches(#"^(?:/(?:usr/)?bin/)?(?:bash|sh|zsh|python3?|node)\s+"#, tail, caseInsensitive: true) {
                text = "分析与处理数据 · \(tail)"
            } else {
                text = isChinese ? "分析与处理数据" : "Processing data"
            }
        }

        let parts = splitMiddleDot(text)
        if !parts.isEmpty && parts.allSatisfy({ matches(#"^[a-zA-Z][a-zA-Z0-9_.:-]*$"#, $0) }) {
            if let mapped = parts.reversed().compactMap({ mapRawToolName($0, isChinese: isChinese) }).first {
                if !allowGenericAction && isGenericOrNoisyTaskLabel(mapped) { return nil }
                return clip(mapped, maxLen: maxLen)
            }
            return nil
        }

        if matches(#"^(?:/(?:usr/)?bin/)?(?:bash|sh|zsh|dash|fish|python3?|node|tsx|ts-node|ruby|perl)\s+"#, text, caseInsensitive: true) || looksLikeCommandOrCode(text) {
            let inferred = inferActionFromCommand(text, isChinese: isChinese) ?? inferFriendlyCommandLabel(text, isChinese: isChinese)
            if !allowGenericAction && (inferred == nil || isGenericOrNoisyTaskLabel(inferred)) { return nil }
            return inferred.map { clip($0, maxLen: maxLen) }
        }

        if !allowGenericAction && isGenericOrNoisyTaskLabel(text) { return nil }
        return clip(text, maxLen: maxLen)
    }

    public static func formatProgressHeadlineAndDetail(
        progress: AgentActiveProgress?,
        fallbackUserTask: String?,
        isRunning: Bool,
        isChinese: Bool
    ) -> (headline: String, detail: String?) {
        let pendingApprovals = progress?.pendingApprovals ?? 0
        let planStatus = progress?.planStatus
        let goalStatus = progress?.goalStatus
        let workers = max(0, (progress?.runningWorkers ?? 0) + (progress?.runningJobs ?? 0))
        let hasRatio = hasGenuineOpenTaskRatio(done: progress?.done, total: progress?.total, open: effectiveOpenCount(for: progress))

        let cleanGoal = cleanNaturalTaskText(progress?.goalObjective, isChinese: isChinese, maxLen: 60)
        let cleanPlan = cleanNaturalTaskText(progress?.planTitle, isChinese: isChinese, maxLen: 60)
        let cleanWorkerTitle = progress?.workersPreview.first.flatMap {
            summarizeUserPromptForTask($0.title, maxLen: 48) ?? cleanNaturalTaskText($0.title, isChinese: isChinese, maxLen: 48)
        }
        let cleanTitle = cleanNaturalTaskText(progress?.title, isChinese: isChinese, maxLen: 56)
        let cleanSummary = cleanNaturalTaskText(progress?.summary, isChinese: isChinese, maxLen: 56)
        let cleanStepStrict = cleanNaturalTaskText(progress?.currentStep, isChinese: isChinese, maxLen: 56)
        let cleanUserHint = summarizeUserPromptForTask(fallbackUserTask, maxLen: 48)

        let headline: String
        if planStatus == "awaiting_approval" {
            headline = cleanPlan.map { isChinese ? "计划待确认：\($0)" : "Review plan: \($0)" }
                ?? (isChinese ? "计划待你确认" : "Plan awaiting review")
        } else if pendingApprovals > 0 {
            headline = isChinese ? "有操作等待你确认" : "Action needs approval"
        } else if goalStatus == "blocked" {
            headline = cleanGoal ?? (isChinese ? "任务需要你介入" : "Task needs your input")
        } else if goalStatus == "active", let cleanGoal {
            headline = cleanGoal
        } else if planStatus == "planning", let cleanPlan {
            headline = cleanPlan
        } else {
            headline = cleanWorkerTitle
                ?? cleanTitle
                ?? cleanSummary
                ?? cleanStepStrict
                ?? cleanUserHint
                ?? progress?.workersPreview.first.flatMap { cleanNaturalTaskText($0.activity, isChinese: isChinese, maxLen: 48, allowGenericAction: true) }
                ?? cleanNaturalTaskText(progress?.currentStep, isChinese: isChinese, maxLen: 48, allowGenericAction: true)
                ?? progress?.liveStepToolName.flatMap { mapRawToolName($0, isChinese: isChinese) }
                ?? (isChinese ? "正在处理你的请求" : "Working on your request")
        }

        let liveActionCandidate = progress?.workersPreview.first.flatMap {
            cleanNaturalTaskText($0.activity, isChinese: isChinese, maxLen: 48, allowGenericAction: true)
        }
            ?? cleanNaturalTaskText(progress?.currentStep, isChinese: isChinese, maxLen: 48, allowGenericAction: true)
            ?? progress?.liveStepToolName.flatMap { mapRawToolName($0, isChinese: isChinese) }

        let formattedLiveAction: String? = liveActionCandidate.flatMap { rawAct in
            guard !isSameMeaning(rawAct, headline), !isPureStepOrRatio(rawAct) else { return nil }
            if isChinese && !rawAct.hasPrefix("正在") && !rawAct.hasPrefix("在") && !rawAct.hasPrefix("等待") && !rawAct.hasPrefix("待") && !rawAct.hasPrefix("已完成") && !rawAct.hasPrefix("处理中") {
                return "正在\(rawAct)"
            }
            return rawAct
        }

        let detail: String?
        if let formattedLiveAction {
            detail = formattedLiveAction
        } else if hasRatio, let progress {
            detail = isChinese ? "已完成 \(progress.done)/\(progress.total) 项任务" : "\(progress.done) of \(progress.total) tasks done"
        } else if workers > 0 && !isRunning {
            detail = isChinese ? "后台持续处理中，主聊可随时对话" : "Running in background · Chat ready"
        } else if workers > 0 && isRunning {
            detail = isChinese ? "多路并行处理中" : "Working across tasks"
        } else {
            detail = nil
        }

        return (headline, detail)
    }

    public static func extractCapsuleShortText(
        headline: String?,
        liveAction: String?,
        isDone: Bool = false,
        isError: Bool = false,
        isApproval: Bool = false,
        isSubagents: Bool = false,
        isChinese: Bool,
        maxChars: Int = 7
    ) -> String {
        if isDone { return isChinese ? "已完成" : "Done" }
        if isError { return isChinese ? "已出错" : "Error" }
        if isApproval { return isChinese ? "待确认" : "Review" }

        let cleanedHeadline = replaceRegex(#"^(?:正在|继续|开始|在远程电脑|帮我)"#, in: (headline ?? "").trimmingCharacters(in: .whitespacesAndNewlines), with: "")
        let firstClause = cleanedHeadline
            .components(separatedBy: CharacterSet(charactersIn: "，,、:：·•—-。！!？? "))
            .first(where: { !$0.isEmpty }) ?? ""

        if isChinese && !firstClause.isEmpty && !isGenericOrNoisyTaskLabel(firstClause) {
            let hasCJK = firstClause.unicodeScalars.contains { (0x4E00...0x9FFF).contains($0.value) }
            if hasCJK && firstClause.count >= 2 && firstClause.count <= maxChars {
                return firstClause
            }
        }

        let combined = [liveAction, headline].compactMap { $0 }.joined(separator: " ").lowercased()
        if let tag = inferShortSemanticTag(combined, isChinese: isChinese) {
            return String(tag.prefix(max(1, maxChars)))
        }
        return isSubagents ? (isChinese ? "后台处理" : "Working") : (isChinese ? "处理中" : "Working")
    }

    public static func sanitizeWidgetReasonLabel(
        rawZh: String,
        rawEn: String,
        isChinese: Bool,
        statusKind: WidgetDeckStatusKind,
        progress: WidgetDeckProgress?
    ) -> String {
        let raw = (isChinese ? rawZh : rawEn).trimmingCharacters(in: .whitespacesAndNewlines)
        guard statusKind == .running else {
            if !raw.isEmpty { return raw }
            switch statusKind {
            case .pending: return isChinese ? "待确认" : "Action"
            case .unread: return isChinese ? "未读" : "Unread"
            case .idle: return isChinese ? "常用" : "Recent"
            case .running: return isChinese ? "处理中" : "Working"
            }
        }
        guard !raw.isEmpty else { return isChinese ? "处理中" : "Working" }
        let lower = raw.lowercased()
        if lower.hasPrefix("目标") || lower.hasPrefix("goal") {
            return isChinese ? "推进目标" : "On goal"
        }
        if lower == "实时执行" || lower == "live step" || lower == "运行脚本" || lower == "running script" {
            return isChinese ? "处理中" : "Working"
        }
        if let pair = extractRatio(from: raw) {
            return hasGenuineOpenTaskRatio(done: pair.0, total: pair.1, open: progress?.open)
                ? (isChinese ? "进行中 \(pair.0)/\(pair.1)" : "Running \(pair.0)/\(pair.1)")
                : (isChinese ? "处理中" : "Working")
        }
        return raw
    }

    public static func sanitizeWidgetPreview(
        raw: String?,
        progress: WidgetDeckProgress?,
        fallbackUserTask: String?,
        statusKind: WidgetDeckStatusKind,
        isChinese: Bool
    ) -> String {
        let cleanedRaw = cleanNaturalTaskText(raw, isChinese: isChinese, maxLen: 96)
        let cleanedStep = cleanNaturalTaskText(progress?.currentStep, isChinese: isChinese, maxLen: 96)
        let cleanedHint = summarizeUserPromptForTask(fallbackUserTask, maxLen: 48)

        if statusKind == .running {
            if let cleanedStep, let cleanedRaw, !isSameMeaning(cleanedStep, cleanedRaw), cleanedRaw.count <= 40, cleanedStep.count <= 40 {
                return "\(cleanedRaw) · \(cleanedStep)"
            }
            return cleanedStep
                ?? cleanedRaw
                ?? cleanedHint
                ?? cleanNaturalTaskText(progress?.currentStep ?? raw, isChinese: isChinese, maxLen: 96, allowGenericAction: true)
                ?? (isChinese ? "正在整理并处理你的请求…" : "Working on your request…")
        }
        if statusKind == .pending {
            return cleanedRaw ?? cleanedStep ?? (isChinese ? "等待你的确认" : "Waiting for your confirmation")
        }
        let trimmed = (raw ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty { return trimmed }
        return cleanedStep ?? (isChinese ? "点按开始对话" : "Tap to start chatting")
    }

    public static func mapRawToolName(_ toolName: String, isChinese: Bool) -> String? {
        let lower = toolName.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !lower.isEmpty else { return nil }
        if lower.contains("web_search") || lower.contains("search_web") || lower.contains("websearch") {
            return isChinese ? "搜索网页" : "Searching web"
        }
        if lower.contains("web_fetch") || lower.contains("webfetch") || lower.contains("fetch_url") || lower.contains("read_webpage") {
            return isChinese ? "阅读网页" : "Reading webpage"
        }
        if lower.contains("browser") || lower.contains("playwright") || lower.contains("oasis") {
            return isChinese ? "操作浏览器" : "Using browser"
        }
        if lower.contains("screenshot") || lower.contains("observe") {
            return isChinese ? "查看屏幕画面" : "Viewing screen"
        }
        if lower.contains("read_file") || lower.contains("doc_extract") {
            return isChinese ? "读取文件" : "Reading file"
        }
        if lower.contains("write_file") || lower.contains("edit_file") || lower.contains("apply_patch") {
            return isChinese ? "修改代码" : "Editing file"
        }
        if lower.contains("grep") || lower.contains("glob") || lower.contains("search_files") {
            return isChinese ? "检索代码" : "Searching code"
        }
        if lower.contains("list_files") {
            return isChinese ? "浏览目录文件" : "Listing files"
        }
        if ["box_exec", "await_shell", "run_command", "shell", "bash", "zsh", "sh"].contains(lower) {
            return isChinese ? "执行命令" : "Running command"
        }
        if lower.contains("computer") || lower.contains("gui") || lower.contains("cua_") {
            return isChinese ? "操作电脑界面" : "Operating computer"
        }
        if lower.contains("image") { return isChinese ? "生成图片" : "Generating image" }
        if lower.contains("video") { return isChinese ? "生成视频" : "Generating video" }
        if lower.contains("voice") || lower.contains("tts") || lower.contains("synthesize") {
            return isChinese ? "合成语音" : "Generating speech"
        }
        if lower.contains("transcribe") { return isChinese ? "转写语音" : "Transcribing audio" }
        if lower.contains("memory") || lower.contains("notes") || lower.contains("note") {
            return isChinese ? "查阅与整理笔记" : "Working with notes"
        }
        return nil
    }

    private static func inferActionFromCommand(_ cmd: String, isChinese: Bool) -> String? {
        let lower = cmd.lowercased()
        if matches(#"\b(?:ego-browser|playwright|puppeteer|chromium|chrome)\b"#, lower) {
            return isChinese ? "操作浏览器采集页面" : "Automating browser"
        }
        if matches(#"\b(?:ssh|scp|rsync)\b"#, lower) {
            return isChinese ? "连接远程主机" : "Connecting to remote host"
        }
        if matches(#"\b(?:vitest|pytest|jest|go\s+test|swift\s+test|cargo\s+test|npm\s+test|pnpm\s+test)\b|gradlew.*\btest\b"#, lower) {
            return isChinese ? "运行测试" : "Running tests"
        }
        if matches(#"\b(?:pnpm\s+build|npm\s+run\s+build|tsc|xcodebuild|gradle|cargo\s+build|vite\s+build|esbuild)\b"#, lower) {
            return isChinese ? "编译构建" : "Building project"
        }
        if matches(#"\bgit\s+(?:log|diff|show)\b"#, lower) {
            return isChinese ? "查阅代码变更" : "Reviewing code changes"
        }
        if matches(#"\b(?:python3?|node|tsx|ts-node|ruby|perl)\b"#, lower) {
            return isChinese ? "分析与处理数据" : "Processing data"
        }
        return nil
    }

    private static func inferShortSemanticTag(_ textLower: String, isChinese: Bool) -> String? {
        if textLower.contains("测试") || textLower.contains("test") || textLower.contains("pytest") || textLower.contains("vitest") {
            return isChinese ? "运行测试" : "Testing"
        }
        if textLower.contains("编译") || textLower.contains("构建") || textLower.contains("打包") || textLower.contains("build") {
            return isChinese ? "编译构建" : "Build"
        }
        if textLower.contains("修改代码") || textLower.contains("编辑") || textLower.contains("patch") || textLower.contains("code") || textLower.contains("代码") {
            return isChinese ? "修改代码" : "Coding"
        }
        if textLower.contains("检索") || textLower.contains("搜索") || textLower.contains("查资料") || textLower.contains("查阅") || textLower.contains("网页") || textLower.contains("search") || textLower.contains("web") {
            return isChinese ? "查阅资料" : "Search"
        }
        if textLower.contains("浏览器") || textLower.contains("采集") || textLower.contains("browser") {
            return isChinese ? "操作网页" : "Browser"
        }
        if textLower.contains("远程电脑") || textLower.contains("屏幕") || textLower.contains("桌面") || textLower.contains("desktop") || textLower.contains("computer") {
            return isChinese ? "操作电脑" : "Desktop"
        }
        if textLower.contains("数据") || textLower.contains("统计") || textLower.contains("分析") || textLower.contains("报告") || textLower.contains("日志") || textLower.contains("data") || textLower.contains("analyz") {
            return isChinese ? "分析数据" : "Analyze"
        }
        if textLower.contains("整理") || textLower.contains("文档") || textLower.contains("笔记") || textLower.contains("总结") || textLower.contains("发布") || textLower.contains("doc") || textLower.contains("note") {
            return isChinese ? "整理文档" : "Notes"
        }
        if textLower.contains("图片") || textLower.contains("视频") || textLower.contains("语音") || textLower.contains("image") || textLower.contains("video") || textLower.contains("voice") {
            return isChinese ? "生成内容" : "Create"
        }
        if textLower.contains("远程主机") || textLower.contains("连接") || textLower.contains("部署") || textLower.contains("ssh") || textLower.contains("deploy") {
            return isChinese ? "连接主机" : "Remote"
        }
        return nil
    }

    private static func isStatusCheck(_ s: String) -> Bool {
        if matches(#"^(?:现在|目前|请问|喂|嘿)?\s*(?:进展|进度|情况|测试|任务)?\s*(?:如何|怎么样|咋样|咋样了|怎么样了|好了吗|好了没|弄好了吗|做完了吗|搞定了吗|完成了吗|卡住了吗|卡了吗|还在跑吗|还在做吗|还在弄吗|在干嘛|在做什么|什么情况|跑到哪了|哪一步了|还要多久|多久)[？?！!。.\s]*$"#, s) {
            return true
        }
        return matches(#"^(?:status|progress|update|any updates?|how(?:'s| is) it going|how far along|are you done|done yet|still running|still working|stuck|what are you doing|eta)[?!.\s]*$"#, s, caseInsensitive: true)
    }

    private static func isPureStepOrRatio(_ s: String) -> Bool {
        if matches(#"^\d+\s*/\s*\d+$"#, s) { return true }
        if matches(#"^(?:目标轮次|目标|goal\s*round|round|goal)\s*\d+\s*/\s*\d+$"#, s, caseInsensitive: true) { return true }
        return matches(#"^(?:正在推进第\s*\d+\s*[轮步].*|第\s*\d+\s*[轮步]|working on step\s*\d+.*|step\s*#?\d+|round\s+\d+(?:\s*/\s*\d+)?)$"#, s, caseInsensitive: true)
    }

    private static func extractRatio(from raw: String) -> (Int, Int)? {
        guard let regex = try? NSRegularExpression(pattern: #"^(?:进行中|running|目标|goal)?\s*(\d+)\s*/\s*(\d+)$"#, options: [.caseInsensitive]),
              let match = regex.firstMatch(in: raw, range: NSRange(raw.startIndex..., in: raw)),
              let r1 = Range(match.range(at: 1), in: raw),
              let r2 = Range(match.range(at: 2), in: raw),
              let d = Int(raw[r1]),
              let t = Int(raw[r2])
        else { return nil }
        return (d, t)
    }

    private static func isSameMeaning(_ a: String, _ b: String) -> Bool {
        func norm(_ s: String) -> String {
            var x = s.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if x.hasPrefix("正在") { x.removeFirst(2) }
            return x.trimmingCharacters(in: CharacterSet(charactersIn: "…."))
        }
        let na = norm(a)
        let nb = norm(b)
        if na.isEmpty || nb.isEmpty { return true }
        return na == nb || nb.contains(na) || na.contains(nb)
    }

    private static func splitMiddleDot(_ text: String) -> [String] {
        text.replacingOccurrences(of: "•", with: "·")
            .components(separatedBy: "·")
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
    }

    private static func clip(_ text: String, maxLen: Int) -> String {
        let safe = max(4, maxLen)
        if text.count <= safe { return text }
        return String(text.prefix(safe - 1)).trimmingCharacters(in: .whitespaces) + "…"
    }

    nonisolated private static let regexCacheLock = NSLock()
    nonisolated(unsafe) private static var regexCache: [String: NSRegularExpression] = [:]

    nonisolated private static func cachedRegex(_ pattern: String, caseInsensitive: Bool) -> NSRegularExpression? {
        let key = caseInsensitive ? "i:\(pattern)" : "s:\(pattern)"
        regexCacheLock.lock()
        if let hit = regexCache[key] {
            regexCacheLock.unlock()
            return hit
        }
        regexCacheLock.unlock()
        let opts: NSRegularExpression.Options = caseInsensitive ? [.caseInsensitive] : []
        guard let regex = try? NSRegularExpression(pattern: pattern, options: opts) else { return nil }
        regexCacheLock.lock()
        regexCache[key] = regex
        regexCacheLock.unlock()
        return regex
    }

    private static func matches(_ pattern: String, _ text: String, caseInsensitive: Bool = false) -> Bool {
        guard let regex = cachedRegex(pattern, caseInsensitive: caseInsensitive) else { return false }
        return regex.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)) != nil
    }

    private static func replaceRegex(_ pattern: String, in text: String, with template: String, caseInsensitive: Bool = false) -> String {
        guard let regex = cachedRegex(pattern, caseInsensitive: caseInsensitive) else { return text }
        return regex.stringByReplacingMatches(in: text, range: NSRange(text.startIndex..., in: text), withTemplate: template)
    }
}
