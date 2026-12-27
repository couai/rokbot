import Foundation

public enum SettingsSearchDestination: String, Sendable, Hashable, Codable {
    case account
    case accountSwitcher
    case appearance
    case language
    case avatarStyle
    case widgetStyle
    case haptics
    case suggestions
    case proactive
    case taskProgress
    case notifications
    case models
    case usage
    case autoReview
    case vault
    case plugins
    case connectors
    case computers
    case memory
    case migrate
    case library
    case context
    case timezone
    case connection
    case diagnostics
    case updates
    case about
    case signOut
}

public struct SettingsSearchItem: Sendable, Identifiable, Hashable {
    public let id: String
    public let titleZh: String
    public let titleEn: String
    public let subtitleZh: String
    public let subtitleEn: String
    public let sectionZh: String
    public let sectionEn: String
    public let keywords: [String]
    public let sfSymbol: String
    public let anchor: String
    public let destination: SettingsSearchDestination
    public let adminOnly: Bool
    public let isSection: Bool

    public init(
        id: String,
        titleZh: String,
        titleEn: String,
        subtitleZh: String,
        subtitleEn: String,
        sectionZh: String,
        sectionEn: String,
        keywords: [String],
        sfSymbol: String,
        anchor: String,
        destination: SettingsSearchDestination,
        adminOnly: Bool = false,
        isSection: Bool = false
    ) {
        self.id = id
        self.titleZh = titleZh
        self.titleEn = titleEn
        self.subtitleZh = subtitleZh
        self.subtitleEn = subtitleEn
        self.sectionZh = sectionZh
        self.sectionEn = sectionEn
        self.keywords = keywords
        self.sfSymbol = sfSymbol
        self.anchor = anchor
        self.destination = destination
        self.adminOnly = adminOnly
        self.isSection = isSection
    }
}

public enum SettingsSearchCatalog {
    private static let secAccountZh = "账户"
    private static let secAccountEn = "Account"
    private static let secPrefZh = "偏好设置"
    private static let secPrefEn = "Preferences"
    private static let secModelZh = "模型与安全"
    private static let secModelEn = "Models & Safety"
    private static let secExtZh = "扩展与能力"
    private static let secExtEn = "Extensions"
    private static let secSysZh = "系统与数据"
    private static let secSysEn = "System & Data"

    public static let allItems: [SettingsSearchItem] = [
        // Account
        SettingsSearchItem(
            id: "account",
            titleZh: "账户与个人资料",
            titleEn: "Account & Profile",
            subtitleZh: "修改显示名称、个人头像与密码",
            subtitleEn: "Edit display name, profile photo, and password",
            sectionZh: secAccountZh,
            sectionEn: secAccountEn,
            keywords: ["account", "profile", "password", "zhanghu", "gerenziliao", "mima", "grzl"],
            sfSymbol: "person.crop.circle",
            anchor: "account",
            destination: .account,
            isSection: true
        ),
        SettingsSearchItem(
            id: "account.switch",
            titleZh: "切换 / 管理账号",
            titleEn: "Switch / Manage Accounts",
            subtitleZh: "在已保存的多个 Host 账号间切换或添加新账号",
            subtitleEn: "Switch between saved Host accounts or add a new account",
            sectionZh: secAccountZh,
            sectionEn: secAccountEn,
            keywords: ["switch account", "qiehuan", "zhanghao", "qhzh", "multi account"],
            sfSymbol: "person.2.circle",
            anchor: "account",
            destination: .accountSwitcher
        ),
        SettingsSearchItem(
            id: "account.connection",
            titleZh: "连接状态与账号安全",
            titleEn: "Connection & Security",
            subtitleZh: "查看当前 Host 连接状态与设备安全设置",
            subtitleEn: "Inspect Host connection status and device security",
            sectionZh: secAccountZh,
            sectionEn: secAccountEn,
            keywords: ["connection", "security", "host", "lianjie", "anquan"],
            sfSymbol: "network",
            anchor: "account",
            destination: .connection
        ),
        SettingsSearchItem(
            id: "account.signOut",
            titleZh: "退出登录",
            titleEn: "Sign Out",
            subtitleZh: "退出当前设备会话并返回登录页面",
            subtitleEn: "Sign out of this device and return to Sign In",
            sectionZh: secAccountZh,
            sectionEn: secAccountEn,
            keywords: ["sign out", "logout", "tuichu", "denglu", "tcdl"],
            sfSymbol: "rectangle.portrait.and.arrow.right",
            anchor: "account",
            destination: .signOut
        ),

        // Preferences
        SettingsSearchItem(
            id: "appearance",
            titleZh: "外观与交互",
            titleEn: "Appearance & Interaction",
            subtitleZh: "浅色/深色主题、界面语言、动态图标与触感反馈",
            subtitleEn: "Theme, language, living icons, and haptic feedback",
            sectionZh: secPrefZh,
            sectionEn: secPrefEn,
            keywords: ["appearance", "theme", "dark mode", "light mode", "waiguan", "zhuti", "wg", "drkmd", "shense", "qianse"],
            sfSymbol: "paintpalette",
            anchor: "appearance",
            destination: .appearance,
            isSection: true
        ),
        SettingsSearchItem(
            id: "appearance.language",
            titleZh: "界面语言",
            titleEn: "Language",
            subtitleZh: "切换简体中文、繁体中文、English 及多国语言",
            subtitleEn: "Switch interface language (English, Chinese, and more)",
            sectionZh: secPrefZh,
            sectionEn: secPrefEn,
            keywords: ["language", "locale", "i18n", "yuyan", "yy", "chinese", "english"],
            sfSymbol: "globe",
            anchor: "appearance",
            destination: .language
        ),
        SettingsSearchItem(
            id: "appearance.avatarStyle",
            titleZh: "Bot 动态图标风格",
            titleEn: "Bot Living Icon Style",
            subtitleZh: "切换 Bot 全局动态头像造型与配色风格",
            subtitleEn: "Choose global living avatar style for Bots",
            sectionZh: secPrefZh,
            sectionEn: secPrefEn,
            keywords: ["avatar style", "icon", "orb", "pixel", "touxiang", "tubiao", "fengge", "txfg"],
            sfSymbol: "face.smiling",
            anchor: "appearance",
            destination: .avatarStyle
        ),
        SettingsSearchItem(
            id: "appearance.widgetStyle",
            titleZh: "桌面小卡片样式",
            titleEn: "Home Screen Widgets",
            subtitleZh: "自定义小卡片配色、密度、实时预览并添加到主屏",
            subtitleEn: "Customize widget style, preview layouts, and add to Home Screen",
            sectionZh: secPrefZh,
            sectionEn: secPrefEn,
            keywords: ["widget", "widgets", "home screen", "xiaokapian", "xkp", "zhuomian", "kapian", "小卡片", "小组件", "桌面", "主屏", "样式", "预览"],
            sfSymbol: "square.grid.2x2",
            anchor: "widget-style",
            destination: .widgetStyle
        ),
        SettingsSearchItem(
            id: "appearance.haptics",
            titleZh: "触感反馈",
            titleEn: "Haptics",
            subtitleZh: "开启或关闭操作振动与触觉反馈",
            subtitleEn: "Toggle subtle haptic vibration feedback",
            sectionZh: secPrefZh,
            sectionEn: secPrefEn,
            keywords: ["haptics", "vibration", "chugan", "zhendong", "cgfk"],
            sfSymbol: "hand.tap",
            anchor: "appearance",
            destination: .haptics
        ),
        SettingsSearchItem(
            id: "suggestions",
            titleZh: "对话与流式",
            titleEn: "Chat & Streaming",
            subtitleZh: "流式回答、输入建议、补全与常用语",
            subtitleEn: "Streaming replies, input suggestions, completion & quick phrases",
            sectionZh: secPrefZh,
            sectionEn: secPrefEn,
            keywords: ["streaming", "chat", "suggestions", "quick phrases", "duihua", "liushi", "jianyi", "changyongyu", "lshd", "srjy"],
            sfSymbol: "sparkles",
            anchor: "input-suggestions",
            destination: .suggestions,
            isSection: true
        ),
        SettingsSearchItem(
            id: "proactive",
            titleZh: "主动互动",
            titleEn: "Proactive",
            subtitleZh: "主动总结进展、免打扰时段、主动打电话与频率上限",
            subtitleEn: "Proactive check-ins, proactive calls, quiet hours, and daily limits",
            sectionZh: secPrefZh,
            sectionEn: secPrefEn,
            keywords: ["proactive", "quiet hours", "qh", "dnd", "zhudong", "hudong", "miandarao", "zdhd", "mdr", "call", "phone", "incoming call", "dianhua", "打电话", "来电"],
            sfSymbol: "bolt.fill",
            anchor: "proactive-interaction",
            destination: .proactive,
            isSection: true
        ),
        SettingsSearchItem(
            id: "taskProgress",
            titleZh: "任务进度看板",
            titleEn: "Task Progress Board",
            subtitleZh: "查看并管理所有 Bot 的进行中任务",
            subtitleEn: "Track and manage active tasks across Bots",
            sectionZh: secPrefZh,
            sectionEn: secPrefEn,
            keywords: ["task", "progress", "board", "renwu", "jindu", "kanban", "rwjd"],
            sfSymbol: "checklist",
            anchor: "task-progress",
            destination: .taskProgress
        ),
        SettingsSearchItem(
            id: "notifications",
            titleZh: "通知与音效",
            titleEn: "Notifications & Sound",
            subtitleZh: "提醒频率、5 种提示音预览与自定义音效",
            subtitleEn: "Alert frequency, sound preview, and custom audio",
            sectionZh: secPrefZh,
            sectionEn: secPrefEn,
            keywords: ["notifications", "sound", "alert", "ringtone", "tongzhi", "yinxiao", "tishiyin", "tsy"],
            sfSymbol: "bell",
            anchor: "notifications",
            destination: .notifications,
            isSection: true
        ),

        // Models & Safety
        SettingsSearchItem(
            id: "models",
            titleZh: "默认模型",
            titleEn: "Default Model",
            subtitleZh: "默认模型路由、提供商与档案切换",
            subtitleEn: "Default model route, providers, and profiles",
            sectionZh: secModelZh,
            sectionEn: secModelEn,
            keywords: ["model", "models", "llm", "moxing", "mx", "openai", "claude", "gemini", "mrmx"],
            sfSymbol: "cpu",
            anchor: "model",
            destination: .models,
            adminOnly: true,
            isSection: true
        ),
        SettingsSearchItem(
            id: "usage",
            titleZh: "用量统计",
            titleEn: "Usage",
            subtitleZh: "按日期范围与模型查看 Token 消耗与速度",
            subtitleEn: "Review token usage trends and breakdowns by model",
            sectionZh: secModelZh,
            sectionEn: secModelEn,
            keywords: ["usage", "tokens", "yongliang", "yl", "tongji", "cost", "analytics"],
            sfSymbol: "chart.bar.fill",
            anchor: "usage",
            destination: .usage,
            isSection: true
        ),
        SettingsSearchItem(
            id: "autoReview",
            titleZh: "自动审查",
            titleEn: "Auto Review",
            subtitleZh: "本地工具执行权限与高风险命令放行/拦截规则",
            subtitleEn: "Local tool permissions and automatic allow/block rules",
            sectionZh: secModelZh,
            sectionEn: secModelEn,
            keywords: ["autoreview", "auto review", "safety", "shencha", "zidongshencha", "zdsc", "permission", "rule"],
            sfSymbol: "checkmark.shield",
            anchor: "auto-review",
            destination: .autoReview,
            adminOnly: true,
            isSection: true
        ),
        SettingsSearchItem(
            id: "vault",
            titleZh: "密钥保险库",
            titleEn: "Vault Secrets",
            subtitleZh: "新增、编辑、查看与删除加密环境变量及密钥",
            subtitleEn: "Create, edit, reveal, and delete encrypted env vars & secrets",
            sectionZh: secModelZh,
            sectionEn: secModelEn,
            keywords: ["vault", "secrets", "secret", "env", "miyao", "baoxianku", "my", "bxk", "api key", "token", "edit", "bianji", "xiugai"],
            sfSymbol: "key.fill",
            anchor: "vault",
            destination: .vault,
            adminOnly: false,
            isSection: true
        ),

        // Extensions
        SettingsSearchItem(
            id: "plugins",
            titleZh: "插件市场与扩展",
            titleEn: "Plugins & Marketplace",
            subtitleZh: "UI 主题、扩展槽位与自定义插件工坊",
            subtitleEn: "UI themes, slot extensions & custom studio",
            sectionZh: secExtZh,
            sectionEn: secExtEn,
            keywords: ["plugins", "marketplace", "extension", "chajian", "shichang", "cjsc", "studio"],
            sfSymbol: "puzzlepiece.extension.fill",
            anchor: "plugins",
            destination: .plugins,
            adminOnly: true,
            isSection: true
        ),
        SettingsSearchItem(
            id: "connectors",
            titleZh: "连接应用",
            titleEn: "Connect apps",
            subtitleZh: "MCP、CUA 桌面操控与 OAuth 连接器",
            subtitleEn: "MCP, Desktop CUA & OAuth connectors",
            sectionZh: secExtZh,
            sectionEn: secExtEn,
            keywords: ["connectors", "mcp", "oauth", "cua", "lianjieyingyong", "ljyy", "composio"],
            sfSymbol: "point.3.connected.trianglepath.dotted",
            anchor: "connectors",
            destination: .connectors,
            adminOnly: true,
            isSection: true
        ),
        SettingsSearchItem(
            id: "computers",
            titleZh: "Bot 的电脑",
            titleEn: "Bot computer",
            subtitleZh: "管理云电脑与远程执行节点",
            subtitleEn: "Manage cloud computers and remote execution nodes",
            sectionZh: secExtZh,
            sectionEn: secExtEn,
            keywords: ["computer", "cloud computer", "bot computer", "yundiannao", "ydn", "node", "vnc"],
            sfSymbol: "laptopcomputer",
            anchor: "computers",
            destination: .computers,
            isSection: true
        ),

        // System & Data
        SettingsSearchItem(
            id: "memory",
            titleZh: "长期记忆",
            titleEn: "Long-Term Memory",
            subtitleZh: "管理跨 Bot 共享的用户画像、自动提炼条目与归档",
            subtitleEn: "Manage shared user memory, auto-extracted items & archive",
            sectionZh: secSysZh,
            sectionEn: secSysEn,
            keywords: ["memory", "jiyi", "jy", "dream", "extract", "记忆", "自动提炼", "归档"],
            sfSymbol: "brain.head.profile",
            anchor: "memory",
            destination: .memory,
            isSection: true
        ),
        SettingsSearchItem(
            id: "migrate",
            titleZh: "数据与迁移",
            titleEn: "Data & Migration",
            subtitleZh: "导出/导入工作区快照与跨机迁移",
            subtitleEn: "Export/import workspace snapshots and migrate",
            sectionZh: secSysZh,
            sectionEn: secSysEn,
            keywords: ["migrate", "export", "import", "backup", "shuju", "qianyi", "daoru", "sjqy"],
            sfSymbol: "square.and.arrow.down",
            anchor: "migrate",
            destination: .migrate,
            adminOnly: true,
            isSection: true
        ),
        SettingsSearchItem(
            id: "library",
            titleZh: "资料库",
            titleEn: "Library",
            subtitleZh: "浏览所有 Bot 共享的文档与媒体文件",
            subtitleEn: "Browse shared files and media across all Bots",
            sectionZh: secSysZh,
            sectionEn: secSysEn,
            keywords: ["library", "files", "media", "ziliaoku", "wenjian", "zlk"],
            sfSymbol: "folder",
            anchor: "library",
            destination: .library,
            isSection: true
        ),
        SettingsSearchItem(
            id: "context",
            titleZh: "上下文总览",
            titleEn: "Context",
            subtitleZh: "查看全局上下文窗口与记忆占用",
            subtitleEn: "Inspect global context window and memory usage",
            sectionZh: secSysZh,
            sectionEn: secSysEn,
            keywords: ["context", "memory", "window", "shangxiawen", "jiyi", "sxw"],
            sfSymbol: "square.stack.3d.up",
            anchor: "context",
            destination: .context,
            isSection: true
        ),
        SettingsSearchItem(
            id: "timezone",
            titleZh: "时区",
            titleEn: "Time zone",
            subtitleZh: "自动或手动选择 IANA 时区",
            subtitleEn: "Automatically or manually select an IANA time zone",
            sectionZh: secSysZh,
            sectionEn: secSysEn,
            keywords: ["timezone", "time zone", "tz", "iana", "shiqu", "sq", "utc"],
            sfSymbol: "globe",
            anchor: "timezone",
            destination: .timezone,
            isSection: true
        ),
        SettingsSearchItem(
            id: "diagnostics",
            titleZh: "运行诊断",
            titleEn: "Diagnostics",
            subtitleZh: "检查连接路由、实时事件流与延迟状态",
            subtitleEn: "Inspect connection route, SSE stream, and latency",
            sectionZh: secSysZh,
            sectionEn: secSysEn,
            keywords: ["diagnostics", "debug", "ping", "speedtest", "sse", "zhenduan", "zd", "wangluo"],
            sfSymbol: "waveform.path.ecg",
            anchor: "diagnostics",
            destination: .diagnostics,
            isSection: true
        ),
        SettingsSearchItem(
            id: "updates",
            titleZh: "更新",
            titleEn: "Updates",
            subtitleZh: "检查客户端新版本与远程更新配置",
            subtitleEn: "Check for client updates and remote update backend",
            sectionZh: secSysZh,
            sectionEn: secSysEn,
            keywords: ["updates", "update", "upgrade", "version", "gengxin", "shengji", "gx"],
            sfSymbol: "arrow.down.circle",
            anchor: "updates",
            destination: .updates,
            isSection: true
        ),
        SettingsSearchItem(
            id: "about",
            titleZh: "关于",
            titleEn: "About",
            subtitleZh: "版本信息、新手引导与许可",
            subtitleEn: "Version info, onboarding replay & licenses",
            sectionZh: secSysZh,
            sectionEn: secSysEn,
            keywords: ["about", "version", "license", "onboarding", "guanyu", "banben", "gy", "xinshou"],
            sfSymbol: "info.circle",
            anchor: "about",
            destination: .about,
            isSection: true
        ),
    ]
}

extension SearchScoring {
    private static let separatorScalars: Set<Unicode.Scalar> = [
        " ", "\t", "\n", "-", "_", "/", "·", "(", ")", "（", "）", ".", ":", "：", ","
    ]

    private static func isWordBoundary(_ ch: Character?) -> Bool {
        guard let ch else { return true }
        if ch.unicodeScalars.allSatisfy({ separatorScalars.contains($0) }) { return true }
        return !ch.isLetter && !ch.isNumber
    }

    private static func isCjk(_ text: String) -> Bool {
        text.unicodeScalars.contains { scalar in
            (0x4E00...0x9FFF).contains(scalar.value)
        }
    }

    private static func stripCompact(_ text: String) -> String {
        String(text.filter { ch in
            !ch.unicodeScalars.allSatisfy {
                $0 == " " || $0 == "\t" || $0 == "\n" || $0 == "-" || $0 == "_" ||
                $0 == "/" || $0 == "·" || $0 == "(" || $0 == ")" || $0 == "（" || $0 == "）"
            }
        })
    }

    private static func extractWords(_ text: String) -> [String] {
        var words: [String] = []
        var cur = ""
        for ch in text {
            if ch.isLetter || ch.isNumber {
                cur.append(ch)
            } else if !cur.isEmpty {
                words.append(cur)
                cur = ""
            }
        }
        if !cur.isEmpty { words.append(cur) }
        return words
    }

    private struct SubsequenceMatch {
        let positions: [Int]
        let span: Int
        let consecutiveCount: Int
        let wordStartCount: Int
    }

    private static func findCompactSubsequence(_ normTarget: String, term: String) -> SubsequenceMatch? {
        let targetChars = Array(normTarget)
        let termChars = Array(term)
        let tLen = targetChars.count
        let qLen = termChars.count
        if qLen == 0 || qLen > tLen { return nil }

        var best: SubsequenceMatch? = nil
        var bestScore = Int.min
        let firstChar = termChars[0]

        for start in 0...(tLen - qLen) {
            if targetChars[start] != firstChar { continue }
            var positions: [Int] = [start]
            positions.reserveCapacity(qLen)
            var pos = start + 1
            var consecutiveCount = 0
            var wordStartCount = isWordBoundary(start > 0 ? targetChars[start - 1] : nil) ? 1 : 0
            var ok = true

            for qi in 1..<qLen {
                let ch = termChars[qi]
                let prevPos = positions[qi - 1]
                var chosen = -1
                var chosenPriority = -1

                var i = pos
                while i < tLen {
                    if targetChars[i] == ch {
                        let prevCh = i > 0 ? targetChars[i - 1] : nil
                        let priority = i == prevPos + 1 ? 3 : (isWordBoundary(prevCh) ? 2 : 1)
                        if chosen == -1 || priority > chosenPriority {
                            chosen = i
                            chosenPriority = priority
                            if priority == 3 { break }
                        }
                        if chosen != -1 && i - prevPos > qLen * 4 + 4 { break }
                    }
                    i += 1
                }

                guard chosen != -1 else {
                    ok = false
                    break
                }
                if chosen == prevPos + 1 { consecutiveCount += 1 }
                if isWordBoundary(chosen > 0 ? targetChars[chosen - 1] : nil) { wordStartCount += 1 }
                positions.append(chosen)
                pos = chosen + 1
            }

            guard ok, let first = positions.first, let last = positions.last else { continue }
            let span = last - first + 1
            let candidateScore = wordStartCount * 28 + consecutiveCount * 22 - (span - qLen) * 8
            if candidateScore > bestScore {
                bestScore = candidateScore
                best = SubsequenceMatch(
                    positions: positions,
                    span: span,
                    consecutiveCount: consecutiveCount,
                    wordStartCount: wordStartCount
                )
            }
        }
        return best
    }

    private static func passesSubsequenceGate(_ match: SubsequenceMatch, term: String) -> Bool {
        let qLen = term.count
        if isCjk(term) {
            return match.span <= qLen * 4 + 2
        }
        if qLen == 2 {
            return match.wordStartCount == 2 || match.span <= 3
        }
        return (match.wordStartCount >= 2 && match.span <= qLen * 6) ||
            match.span <= qLen * 2 + 2 ||
            (match.consecutiveCount >= qLen - 2 && match.span <= qLen * 3)
    }

    public static func damerauLevenshtein(_ a: String, _ b: String, maxDist: Int) -> Int {
        let ac = Array(a)
        let bc = Array(b)
        let n = ac.count
        let m = bc.count
        if abs(n - m) > maxDist { return maxDist + 1 }
        if n == 0 { return m <= maxDist ? m : maxDist + 1 }
        if m == 0 { return n <= maxDist ? n : maxDist + 1 }

        var dp = Array(repeating: Array(repeating: 0, count: m + 1), count: n + 1)
        for i in 0...n { dp[i][0] = i }
        for j in 0...m { dp[0][j] = j }

        for i in 1...n {
            var rowMin = maxDist + 1
            let ca = ac[i - 1]
            for j in 1...m {
                let cb = bc[j - 1]
                let cost = ca == cb ? 0 : 1
                var val = min(
                    dp[i - 1][j] + 1,
                    dp[i][j - 1] + 1,
                    dp[i - 1][j - 1] + cost
                )
                if i > 1 && j > 1 && ca == bc[j - 2] && ac[i - 2] == cb {
                    val = min(val, dp[i - 2][j - 2] + 1)
                }
                dp[i][j] = val
                if val < rowMin { rowMin = val }
            }
            if rowMin > maxDist { return maxDist + 1 }
        }
        return dp[n][m]
    }

    public static func fuzzyScoreTerm(_ target: String, term rawTerm: String) -> Int {
        let normTarget = normalize(target)
        let term = normalize(rawTerm)
        guard !normTarget.isEmpty, !term.isEmpty else { return 0 }

        if normTarget == term { return 1000 }
        if normTarget.hasPrefix(term) { return 750 }

        let targetChars = Array(normTarget)
        var searchStart = normTarget.startIndex
        var firstSubIdx: String.Index? = nil
        while searchStart < normTarget.endIndex,
              let range = normTarget.range(of: term, range: searchStart..<normTarget.endIndex) {
            if firstSubIdx == nil { firstSubIdx = range.lowerBound }
            let offset = normTarget.distance(from: normTarget.startIndex, to: range.lowerBound)
            if offset == 0 || isWordBoundary(targetChars[offset - 1]) {
                return 560
            }
            searchStart = normTarget.index(after: range.lowerBound)
        }
        if firstSubIdx != nil { return 400 }

        let compact = stripCompact(normTarget)
        let compactTerm = stripCompact(term)
        if !compactTerm.isEmpty && !compact.isEmpty {
            if compact == compactTerm { return 720 }
            if compact.hasPrefix(compactTerm) { return 520 }
            if compact.contains(compactTerm) { return 360 }
        }

        if term.count >= 2, let sub = findCompactSubsequence(normTarget, term: term),
           passesSubsequenceGate(sub, term: term) {
            let raw = 160 + sub.wordStartCount * 28 + sub.consecutiveCount * 22 - (sub.span - term.count) * 8
            return max(120, min(320, raw))
        }

        if term.count >= 4 && !isCjk(term) {
            let maxDist = term.count >= 7 ? 2 : 1
            let words = extractWords(normTarget)
            let candidates = compact.count <= term.count + maxDist + 2 ? words + [compact] : words
            var bestTypo = 0

            for w in candidates {
                if abs(w.count - term.count) <= maxDist {
                    if term.count == 4 && w.first != term.first { continue }
                    let d = damerauLevenshtein(term, w, maxDist: maxDist)
                    if d <= maxDist {
                        let s = (d == 1 ? 150 : 100) + (w.first == term.first ? 20 : 0)
                        if s > bestTypo { bestTypo = s }
                    }
                }
                if term.count >= 5 && w.count > term.count && w.first == term.first {
                    let prefix = String(w.prefix(term.count))
                    let d = damerauLevenshtein(term, prefix, maxDist: 1)
                    if d <= 1 && 130 > bestTypo {
                        bestTypo = 130
                    }
                }
            }
            if bestTypo > 0 { return bestTypo }
        }

        return 0
    }

    public static func fuzzyScoreFields(_ fields: [(text: String, weight: Int)], query: String) -> Int {
        let terms = tokenize(query)
        guard !terms.isEmpty else { return 1 }
        guard !fields.isEmpty else { return 0 }

        var total = 0
        var allInPrimary = true
        for term in terms {
            var bestForTerm = 0
            for (i, field) in fields.enumerated() {
                guard !field.text.isEmpty else { continue }
                let s = fuzzyScoreTerm(field.text, term: term)
                if i == 0 && s <= 0 { allInPrimary = false }
                let weighted = s * field.weight
                if weighted > bestForTerm { bestForTerm = weighted }
            }
            guard bestForTerm > 0 else { return 0 }
            total += bestForTerm
        }
        let avg = total / terms.count
        return allInPrimary && !fields[0].text.isEmpty ? avg + 500 : avg
    }

    public static func findFuzzyHighlightSpans(in text: String, query: String) -> [SearchHighlightSpan] {
        let terms = tokenize(query)
        guard !text.isEmpty, !terms.isEmpty else { return [] }

        let origChars = Array(text)
        var normScalars: [Character] = []
        var indexMap: [Int] = []
        normScalars.reserveCapacity(origChars.count)
        indexMap.reserveCapacity(origChars.count)

        for (i, ch) in origChars.enumerated() {
            let piece = String(ch).decomposedStringWithCompatibilityMapping
            for scalar in piece.unicodeScalars {
                if scalar.properties.generalCategory == .nonspacingMark { continue }
                for lowerCh in String(scalar).lowercased() {
                    normScalars.append(lowerCh)
                    indexMap.append(i)
                }
            }
        }
        guard !normScalars.isEmpty else { return [] }
        let normStr = String(normScalars)

        var rawSpans: [SearchHighlightSpan] = []
        for term in terms {
            var foundAny = false
            var searchStart = normStr.startIndex
            while searchStart < normStr.endIndex,
                  let found = normStr.range(of: term, range: searchStart..<normStr.endIndex) {
                foundAny = true
                let startOffset = normStr.distance(from: normStr.startIndex, to: found.lowerBound)
                let endOffset = min(indexMap.count - 1, normStr.distance(from: normStr.startIndex, to: found.upperBound) - 1)
                if startOffset < indexMap.count && endOffset >= startOffset {
                    let origStart = indexMap[startOffset]
                    let origEnd = indexMap[endOffset]
                    if origStart >= 0 && origEnd >= origStart && origEnd < origChars.count {
                        rawSpans.append(SearchHighlightSpan(start: origStart, end: origEnd))
                    }
                }
                searchStart = found.upperBound
            }
            if !foundAny && term.count >= 2,
               let sub = findCompactSubsequence(normStr, term: term),
               passesSubsequenceGate(sub, term: term) {
                for p in sub.positions where p >= 0 && p < indexMap.count {
                    let origIdx = indexMap[p]
                    if origIdx >= 0 && origIdx < origChars.count {
                        rawSpans.append(SearchHighlightSpan(start: origIdx, end: origIdx))
                    }
                }
            }
        }

        guard !rawSpans.isEmpty else { return [] }
        rawSpans.sort { a, b in a.start != b.start ? a.start < b.start : a.end < b.end }
        var merged: [SearchHighlightSpan] = []
        var current = rawSpans[0]
        for next in rawSpans.dropFirst() {
            if next.start <= current.end + 1 {
                current = SearchHighlightSpan(start: current.start, end: max(current.end, next.end))
            } else {
                merged.append(current)
                current = next
            }
        }
        merged.append(current)
        return merged
    }

    public static func findFuzzyHighlightRanges(in text: String, query: String) -> [Range<String.Index>] {
        let spans = findFuzzyHighlightSpans(in: text, query: query)
        return spans.compactMap { span in
            guard let startIdx = text.index(text.startIndex, offsetBy: span.start, limitedBy: text.endIndex),
                  let endIdx = text.index(text.startIndex, offsetBy: span.end + 1, limitedBy: text.endIndex),
                  startIdx < endIdx else { return nil }
            return startIdx..<endIdx
        }
    }

    public static func rankSettings(
        _ items: [SettingsSearchItem] = SettingsSearchCatalog.allItems,
        query: String,
        isAdmin: Bool,
        isZh: Bool = L10n.isChinese
    ) -> [SettingsSearchItem] {
        let visible = isAdmin ? items : items.filter { !$0.adminOnly }
        let terms = tokenize(query)
        if terms.isEmpty {
            return visible.filter(\.isSection)
        }
        var scored: [(SettingsSearchItem, Int, Int)] = []
        for (idx, item) in visible.enumerated() {
            var fields: [(text: String, weight: Int)] = [
                (isZh ? item.titleZh : item.titleEn, 6),
                (isZh ? item.titleEn : item.titleZh, 5),
            ]
            for kw in item.keywords {
                fields.append((kw, 4))
            }
            fields.append((isZh ? item.subtitleZh : item.subtitleEn, 2))
            fields.append((isZh ? item.subtitleEn : item.subtitleZh, 2))
            fields.append((isZh ? item.sectionZh : item.sectionEn, 2))
            fields.append((isZh ? item.sectionEn : item.sectionZh, 2))
            let s = fuzzyScoreFields(fields, query: query)
            if s > 0 {
                scored.append((item, s, idx))
            }
        }
        scored.sort { a, b in
            if a.1 != b.1 { return a.1 > b.1 }
            return a.2 < b.2
        }
        return scored.map(\.0)
    }
}
