package dev.rokbot.app.ui.home

import dev.rokbot.app.ui.settings.SettingsSubpageRoute

/**
 * Navigation target for tapping a Settings hit in global Search.
 */
sealed class SettingsSearchTarget {
    data class Subpage(val route: SettingsSubpageRoute, val anchor: String) : SettingsSearchTarget()
    data class SettingsHome(val anchor: String) : SettingsSearchTarget()
    data object Connectors : SettingsSearchTarget()
    data object AvatarStyle : SettingsSearchTarget()
    data object Computers : SettingsSearchTarget()
    data object Vault : SettingsSearchTarget()
    data object DeviceTools : SettingsSearchTarget()
    data object PushSettings : SettingsSearchTarget()
    data object Updates : SettingsSearchTarget()
    data object Usage : SettingsSearchTarget()
    data object Proactive : SettingsSearchTarget()
    data object TaskProgress : SettingsSearchTarget()
    data object CodingWorkbench : SettingsSearchTarget()
    data object Migrate : SettingsSearchTarget()
    data object About : SettingsSearchTarget()
}

data class SettingsSearchItem(
    val id: String,
    val titleZh: String,
    val titleEn: String,
    val subtitleZh: String,
    val subtitleEn: String,
    val sectionZh: String,
    val sectionEn: String,
    val keywords: List<String>,
    val iconKey: String,
    val target: SettingsSearchTarget,
    val hideForMember: Boolean = false,
    val isSection: Boolean = false
)

object SettingsSearchCatalog {
    private const val SEC_ACCOUNT_ZH = "账户"
    private const val SEC_ACCOUNT_EN = "Account"
    private const val SEC_PREF_ZH = "偏好设置"
    private const val SEC_PREF_EN = "Preferences"
    private const val SEC_MODEL_ZH = "模型与安全"
    private const val SEC_MODEL_EN = "Models & Safety"
    private const val SEC_EXT_ZH = "扩展与能力"
    private const val SEC_EXT_EN = "Extensions"
    private const val SEC_SYS_ZH = "系统与数据"
    private const val SEC_SYS_EN = "System & Data"

    val allItems: List<SettingsSearchItem> = listOf(
        // Account
        SettingsSearchItem(
            id = "account",
            titleZh = "账户与个人资料",
            titleEn = "Account & Profile",
            subtitleZh = "修改显示名称、个人头像与账户信息",
            subtitleEn = "Edit display name, profile photo, and account details",
            sectionZh = SEC_ACCOUNT_ZH,
            sectionEn = SEC_ACCOUNT_EN,
            keywords = listOf("account", "profile", "zhanghu", "gerenziliao", "name", "avatar", "grzl"),
            iconKey = "account",
            target = SettingsSearchTarget.Subpage(SettingsSubpageRoute.ACCOUNT_PROFILE, "account"),
            isSection = true
        ),
        SettingsSearchItem(
            id = "account.password",
            titleZh = "修改密码与安全",
            titleEn = "Change Password & Security",
            subtitleZh = "更新登录密码并管理设备授权",
            subtitleEn = "Update login password and manage device authorization",
            sectionZh = SEC_ACCOUNT_ZH,
            sectionEn = SEC_ACCOUNT_EN,
            keywords = listOf("password", "security", "mima", "xgmm", "anquan", "pwd"),
            iconKey = "key",
            target = SettingsSearchTarget.Subpage(SettingsSubpageRoute.ACCOUNT_PROFILE, "account")
        ),
        SettingsSearchItem(
            id = "account.switch",
            titleZh = "切换账号",
            titleEn = "Switch Account",
            subtitleZh = "在已保存的多个 Host 账号间切换或添加新账号",
            subtitleEn = "Switch between saved Host accounts or add a new account",
            sectionZh = SEC_ACCOUNT_ZH,
            sectionEn = SEC_ACCOUNT_EN,
            keywords = listOf("switch account", "qiehuan", "zhanghao", "qhzh", "multi account"),
            iconKey = "switch_account",
            target = SettingsSearchTarget.SettingsHome("account-switcher")
        ),

        // Preferences
        SettingsSearchItem(
            id = "appearance",
            titleZh = "外观与交互",
            titleEn = "Appearance & Interaction",
            subtitleZh = "浅色/深色主题、界面语言、动态图标与触感反馈",
            subtitleEn = "Theme, language, living icons, and haptic feedback",
            sectionZh = SEC_PREF_ZH,
            sectionEn = SEC_PREF_EN,
            keywords = listOf("appearance", "theme", "dark mode", "light mode", "waiguan", "zhuti", "wg", "drkmd", "shense", "qianse"),
            iconKey = "palette",
            target = SettingsSearchTarget.Subpage(SettingsSubpageRoute.APPEARANCE, "appearance"),
            isSection = true
        ),
        SettingsSearchItem(
            id = "appearance.language",
            titleZh = "界面语言",
            titleEn = "Language",
            subtitleZh = "切换简体中文、繁体中文、English 及多国语言",
            subtitleEn = "Switch interface language (English, Chinese, and more)",
            sectionZh = SEC_PREF_ZH,
            sectionEn = SEC_PREF_EN,
            keywords = listOf("language", "locale", "i18n", "yuyan", "yy", "chinese", "english"),
            iconKey = "language",
            target = SettingsSearchTarget.Subpage(SettingsSubpageRoute.LANGUAGE, "language")
        ),
        SettingsSearchItem(
            id = "appearance.avatar-style",
            titleZh = "Bot 动态图标风格",
            titleEn = "Bot Living Icon Style",
            subtitleZh = "切换 Bot 全局动态头像造型与配色风格",
            subtitleEn = "Choose global living avatar style for Bots",
            sectionZh = SEC_PREF_ZH,
            sectionEn = SEC_PREF_EN,
            keywords = listOf("avatar style", "icon", "orb", "pixel", "touxiang", "tubiao", "fengge", "txfg"),
            iconKey = "palette",
            target = SettingsSearchTarget.AvatarStyle
        ),
        SettingsSearchItem(
            id = "appearance.widgetStyle",
            titleZh = "桌面小卡片样式",
            titleEn = "Home Screen Widgets",
            subtitleZh = "自定义小卡片配色、密度、实时预览并一键添加到桌面",
            subtitleEn = "Customize widget style, preview layouts, and pin to Home Screen",
            sectionZh = SEC_PREF_ZH,
            sectionEn = SEC_PREF_EN,
            keywords = listOf("widget", "widgets", "home screen", "xiaokapian", "xkp", "zhuomian", "kapian", "小卡片", "小组件", "桌面", "样式", "预览"),
            iconKey = "widgets",
            target = SettingsSearchTarget.Subpage(SettingsSubpageRoute.WIDGET_STYLE, "widget-style")
        ),
        SettingsSearchItem(
            id = "appearance.haptics",
            titleZh = "触感反馈",
            titleEn = "Haptics",
            subtitleZh = "开启或关闭操作振动与触觉反馈",
            subtitleEn = "Toggle subtle haptic vibration feedback",
            sectionZh = SEC_PREF_ZH,
            sectionEn = SEC_PREF_EN,
            keywords = listOf("haptics", "vibration", "chugan", "zhendong", "cgfk"),
            iconKey = "haptics",
            target = SettingsSearchTarget.Subpage(SettingsSubpageRoute.HAPTICS, "haptics")
        ),
        SettingsSearchItem(
            id = "suggestions",
            titleZh = "对话与流式",
            titleEn = "Chat & Streaming",
            subtitleZh = "流式回答、输入建议、补全与常用语",
            subtitleEn = "Streaming replies, input suggestions, completion & quick phrases",
            sectionZh = SEC_PREF_ZH,
            sectionEn = SEC_PREF_EN,
            keywords = listOf("streaming", "chat", "suggestions", "quick phrases", "duihua", "liushi", "jianyi", "changyongyu", "lshd", "srjy"),
            iconKey = "sparkles",
            target = SettingsSearchTarget.Subpage(SettingsSubpageRoute.INPUT_SUGGESTIONS, "input-suggestions"),
            isSection = true
        ),
        SettingsSearchItem(
            id = "suggestions.streaming",
            titleZh = "开启流式回答",
            titleEn = "Streaming Replies",
            subtitleZh = "边生成边实时显示回复，或完成后一次性展示",
            subtitleEn = "Stream replies token-by-token as they generate",
            sectionZh = SEC_PREF_ZH,
            sectionEn = SEC_PREF_EN,
            keywords = listOf("streaming", "stream", "token", "liushi", "huida", "lshd"),
            iconKey = "sparkles",
            target = SettingsSearchTarget.Subpage(SettingsSubpageRoute.INPUT_SUGGESTIONS, "streaming")
        ),
        SettingsSearchItem(
            id = "proactive",
            titleZh = "主动互动",
            titleEn = "Proactive",
            subtitleZh = "主动总结进展、免打扰时段与频率上限",
            subtitleEn = "Proactive check-ins, quiet hours, and daily limits",
            sectionZh = SEC_PREF_ZH,
            sectionEn = SEC_PREF_EN,
            keywords = listOf("proactive", "quiet hours", "qh", "dnd", "zhudong", "hudong", "miandarao", "zdhd", "mdr"),
            iconKey = "bolt",
            target = SettingsSearchTarget.Proactive,
            isSection = true
        ),
        SettingsSearchItem(
            id = "tasks.progress",
            titleZh = "任务进度看板",
            titleEn = "Task Progress Board",
            subtitleZh = "查看并管理所有 Bot 的进行中任务",
            subtitleEn = "Track and manage active tasks across Bots",
            sectionZh = SEC_PREF_ZH,
            sectionEn = SEC_PREF_EN,
            keywords = listOf("task", "progress", "board", "renwu", "jindu", "kanban", "rwjd"),
            iconKey = "checklist",
            target = SettingsSearchTarget.TaskProgress
        ),
        SettingsSearchItem(
            id = "notifications",
            titleZh = "通知与音效",
            titleEn = "Notifications & Sound",
            subtitleZh = "提醒频率、5 种提示音预览与自定义音效",
            subtitleEn = "Alert frequency, sound preview, and custom notification audio",
            sectionZh = SEC_PREF_ZH,
            sectionEn = SEC_PREF_EN,
            keywords = listOf("notifications", "sound", "alert", "ringtone", "tongzhi", "yinxiao", "tishiyin", "tsy"),
            iconKey = "notifications",
            target = SettingsSearchTarget.Subpage(SettingsSubpageRoute.SOUND_PREVIEW, "notifications"),
            isSection = true
        ),
        SettingsSearchItem(
            id = "notifications.push",
            titleZh = "推送服务设置",
            titleEn = "Push Notification Settings",
            subtitleZh = "配置后台消息推送渠道与通知测试",
            subtitleEn = "Configure background push channels and test delivery",
            sectionZh = SEC_PREF_ZH,
            sectionEn = SEC_PREF_EN,
            keywords = listOf("push", "fcm", "tuisong", "ts", "alert"),
            iconKey = "notifications",
            target = SettingsSearchTarget.PushSettings
        ),

        // Models & Safety
        SettingsSearchItem(
            id = "models",
            titleZh = "默认模型",
            titleEn = "Default Model",
            subtitleZh = "默认模型路由、提供商与档案切换",
            subtitleEn = "Default model route, providers, and profiles",
            sectionZh = SEC_MODEL_ZH,
            sectionEn = SEC_MODEL_EN,
            keywords = listOf("model", "models", "llm", "moxing", "mx", "openai", "claude", "gemini", "mrmx"),
            iconKey = "memory",
            target = SettingsSearchTarget.Subpage(SettingsSubpageRoute.MODELS, "models"),
            hideForMember = true,
            isSection = true
        ),
        SettingsSearchItem(
            id = "usage",
            titleZh = "用量统计",
            titleEn = "Usage",
            subtitleZh = "按日期范围与模型查看 Token 消耗与速度",
            subtitleEn = "Review token usage trends and breakdowns by model",
            sectionZh = SEC_MODEL_ZH,
            sectionEn = SEC_MODEL_EN,
            keywords = listOf("usage", "tokens", "yongliang", "yl", "tongji", "cost", "analytics"),
            iconKey = "chart",
            target = SettingsSearchTarget.Usage,
            isSection = true
        ),
        SettingsSearchItem(
            id = "autoreview",
            titleZh = "自动审查",
            titleEn = "Auto Review",
            subtitleZh = "本地工具执行权限与高风险命令放行/拦截规则",
            subtitleEn = "Local tool permissions and automatic allow/block rules",
            sectionZh = SEC_MODEL_ZH,
            sectionEn = SEC_MODEL_EN,
            keywords = listOf("autoreview", "auto review", "safety", "shencha", "zidongshencha", "zdsc", "permission", "rule"),
            iconKey = "shield",
            target = SettingsSearchTarget.Subpage(SettingsSubpageRoute.AUTO_REVIEW, "auto-review"),
            hideForMember = true,
            isSection = true
        ),
        SettingsSearchItem(
            id = "vault",
            titleZh = "密钥保险库",
            titleEn = "Vault Secrets",
            subtitleZh = "新增、编辑、查看与删除加密环境变量及密钥",
            subtitleEn = "Create, edit, reveal & delete encrypted env vars and secrets",
            sectionZh = SEC_MODEL_ZH,
            sectionEn = SEC_MODEL_EN,
            keywords = listOf("vault", "secrets", "secret", "env", "miyao", "baoxianku", "my", "bxk", "api key", "edit", "bianji", "xiugai"),
            iconKey = "key",
            target = SettingsSearchTarget.Vault,
            isSection = true
        ),

        // Extensions
        SettingsSearchItem(
            id = "plugins",
            titleZh = "插件市场与扩展",
            titleEn = "Plugin Marketplace",
            subtitleZh = "UI 扩展、主题、斜杠命令与自定义清单",
            subtitleEn = "UI extensions, themes, slash commands & manifests",
            sectionZh = SEC_EXT_ZH,
            sectionEn = SEC_EXT_EN,
            keywords = listOf("plugins", "marketplace", "extension", "chajian", "shichang", "cjsc", "theme"),
            iconKey = "extension",
            target = SettingsSearchTarget.SettingsHome("plugins-open"),
            hideForMember = true,
            isSection = true
        ),
        SettingsSearchItem(
            id = "connectors",
            titleZh = "连接应用",
            titleEn = "Connect apps",
            subtitleZh = "MCP、CUA 桌面操控与 OAuth 连接器",
            subtitleEn = "MCP, Desktop CUA & OAuth connectors",
            sectionZh = SEC_EXT_ZH,
            sectionEn = SEC_EXT_EN,
            keywords = listOf("connectors", "mcp", "oauth", "cua", "lianjieyingyong", "ljyy", "composio"),
            iconKey = "hub",
            target = SettingsSearchTarget.Connectors,
            hideForMember = true,
            isSection = true
        ),
        SettingsSearchItem(
            id = "coding-workbench",
            titleZh = "编码工作台",
            titleEn = "Coding Workbench",
            subtitleZh = "驱动 Codex / Claude Code 会话与审批",
            subtitleEn = "Run Codex / Claude Code sessions and approvals",
            sectionZh = SEC_EXT_ZH,
            sectionEn = SEC_EXT_EN,
            keywords = listOf("coding workbench", "codex", "claude code", "bianma", "gongzuotai", "bmgzt", "terminal"),
            iconKey = "terminal",
            target = SettingsSearchTarget.CodingWorkbench,
            hideForMember = true,
            isSection = true
        ),
        SettingsSearchItem(
            id = "computers",
            titleZh = "Bot 的电脑",
            titleEn = "Bot computer",
            subtitleZh = "查看并管理云电脑与远程执行节点",
            subtitleEn = "Manage cloud computers and remote execution nodes",
            sectionZh = SEC_EXT_ZH,
            sectionEn = SEC_EXT_EN,
            keywords = listOf("computer", "cloud computer", "bot computer", "yundiannao", "ydn", "node", "vnc"),
            iconKey = "computer",
            target = SettingsSearchTarget.Computers,
            isSection = true
        ),
        SettingsSearchItem(
            id = "device-tools",
            titleZh = "设备工具与权限",
            titleEn = "Device Tools",
            subtitleZh = "日历、通讯录、定位、闹钟与通知权限",
            subtitleEn = "Calendar, contacts, location, alarms & notifications",
            sectionZh = SEC_EXT_ZH,
            sectionEn = SEC_EXT_EN,
            keywords = listOf("device tools", "calendar", "contacts", "location", "alarm", "shebei", "quanxian", "rili", "dingwei"),
            iconKey = "device_tools",
            target = SettingsSearchTarget.DeviceTools,
            isSection = true
        ),

        // System & Data
        SettingsSearchItem(
            id = "migrate",
            titleZh = "数据与迁移",
            titleEn = "Data & Migration",
            subtitleZh = "导出/导入工作区快照与从 Grok Bot 迁移",
            subtitleEn = "Export/import snapshots and migrate from Grok Bot",
            sectionZh = SEC_SYS_ZH,
            sectionEn = SEC_SYS_EN,
            keywords = listOf("migrate", "export", "import", "backup", "shuju", "qianyi", "daoru", "sjqy"),
            iconKey = "migrate",
            target = SettingsSearchTarget.Migrate,
            hideForMember = true,
            isSection = true
        ),
        SettingsSearchItem(
            id = "timezone",
            titleZh = "时区",
            titleEn = "Time zone",
            subtitleZh = "自动或手动选择 IANA 时区",
            subtitleEn = "Automatically or manually select an IANA time zone",
            sectionZh = SEC_SYS_ZH,
            sectionEn = SEC_SYS_EN,
            keywords = listOf("timezone", "time zone", "tz", "iana", "shiqu", "sq", "utc"),
            iconKey = "globe",
            target = SettingsSearchTarget.Subpage(SettingsSubpageRoute.TIMEZONE, "timezone"),
            isSection = true
        ),
        SettingsSearchItem(
            id = "diagnostics",
            titleZh = "运行诊断",
            titleEn = "Diagnostics",
            subtitleZh = "检查连接路由、实时事件流、延迟测速与网络状态",
            subtitleEn = "Inspect connection route, SSE stream, ping, and network health",
            sectionZh = SEC_SYS_ZH,
            sectionEn = SEC_SYS_EN,
            keywords = listOf("diagnostics", "debug", "ping", "speedtest", "sse", "zhenduan", "zd", "cesu", "wangluo"),
            iconKey = "diagnostics",
            target = SettingsSearchTarget.Subpage(SettingsSubpageRoute.DIAGNOSTICS, "diagnostics"),
            hideForMember = true,
            isSection = true
        ),
        SettingsSearchItem(
            id = "updates",
            titleZh = "软件更新",
            titleEn = "Software Update",
            subtitleZh = "检查应用新版本、下载与安装更新",
            subtitleEn = "Check for updates, download, and install",
            sectionZh = SEC_SYS_ZH,
            sectionEn = SEC_SYS_EN,
            keywords = listOf("updates", "update", "upgrade", "version", "gengxin", "shengji", "gx"),
            iconKey = "update",
            target = SettingsSearchTarget.Updates,
            isSection = true
        ),
        SettingsSearchItem(
            id = "about",
            titleZh = "关于",
            titleEn = "About",
            subtitleZh = "版本信息、新手引导与开源许可",
            subtitleEn = "Version info, onboarding replay & licenses",
            sectionZh = SEC_SYS_ZH,
            sectionEn = SEC_SYS_EN,
            keywords = listOf("about", "version", "license", "onboarding", "guanyu", "banben", "gy", "xinshou"),
            iconKey = "info",
            target = SettingsSearchTarget.About,
            isSection = true
        )
    )
}
