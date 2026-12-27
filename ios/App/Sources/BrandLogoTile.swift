import RokBotCore
import SwiftUI

public func resolveModelBrandKey(name: String, baseUrl: String = "", extra: String = "") -> String {
    HostModelPickerCore.resolveModelBrandKey(name: name, baseUrl: baseUrl, extra: extra)
}

private let officialBrandKeys: Set<String> = [
    "ai302", "aihubmix", "anthropic", "antigravity", "azure", "baiducloud", "bailian",
    "bedrock", "cerebras", "claude", "cloudflare", "cohere", "cursor",
    "deepseek", "doubao", "fireworks", "gemini", "geminicli", "github",
    "githubcopilot", "google", "grok", "groq", "huggingface", "hunyuan",
    "kimi", "llamacpp", "lmstudio", "minimax", "mistral", "modelscope",
    "moonshot", "newapi", "nvidia", "ollama", "openai", "openrouter",
    "perplexity", "qwen", "replicate", "siliconflow", "stepfun", "together",
    "vertexai", "vllm", "volcengine", "wenxin", "xai", "yi", "zhipu",
]

private let monochromeBrandKeys: Set<String> = [
    "openrouter", "openai", "anthropic", "githubcopilot", "github", "cursor",
    "grok", "xai", "moonshot", "kimi", "stepfun", "yi", "groq", "cerebras",
    "ollama", "lmstudio", "llamacpp", "replicate",
]

private let connectorTileOverrideKeys: Set<String> = ["github", "cloudflare"]

internal func resolveOfficialBrandAsset(brandKey: String) -> (assetName: String, isMonochrome: Bool)? {
    let raw = brandKey.trimmingCharacters(in: .whitespacesAndNewlines)
        .lowercased()
        .replacingOccurrences(of: "_", with: "-")
        .replacingOccurrences(of: " ", with: "-")
    let canonical: String = {
        switch raw {
        case "agy-remote", "antigravity-remote", "antigravity": return "antigravity"
        case "codex", "openai-codex": return "openai"
        case "anthropic-claude": return "claude"
        case "google-gemini": return "gemini"
        case "gemini-cli": return "geminicli"
        case "github-copilot": return "githubcopilot"
        case "qwen-portal": return "qwen"
        case "llama-cpp": return "llamacpp"
        case "lm-studio": return "lmstudio"
        case "vertex-ai": return "vertexai"
        case "baidu-cloud": return "baiducloud"
        case "new-api": return "newapi"
        case "302-ai", "302ai": return "ai302"
        case "hugging-face": return "huggingface"
        default: return raw
        }
    }()
    guard officialBrandKeys.contains(canonical) else { return nil }
    return ("brand-\(canonical)", monochromeBrandKeys.contains(canonical))
}

/// Official vendor vector icon synced from Web/Host @lobehub/icons into Assets.xcassets.
public struct ModelBrandIcon: View {
    public let brandKey: String
    public var fallbackLabel: String = ""
    public var size: CGFloat = 28
    public var framed: Bool = true
    public var isProviderFallback: Bool = false
    public var tintOverride: Color? = nil

    @Environment(\.colorScheme) private var scheme

    public init(
        brandKey: String,
        fallbackLabel: String = "",
        size: CGFloat = 28,
        framed: Bool = true,
        isProviderFallback: Bool = false,
        tintOverride: Color? = nil
    ) {
        self.brandKey = brandKey
        self.fallbackLabel = fallbackLabel
        self.size = size
        self.framed = framed
        self.isProviderFallback = isProviderFallback
        self.tintOverride = tintOverride
    }

    public var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        let asset = resolveOfficialBrandAsset(brandKey: brandKey)
        let corner = size * 0.27

        if !framed {
            if let asset {
                if asset.isMonochrome {
                    Image(asset.assetName)
                        .renderingMode(.template)
                        .resizable()
                        .scaledToFit()
                        .foregroundStyle(tintOverride ?? p.textPrimary)
                        .frame(width: size, height: size)
                } else {
                    Image(asset.assetName)
                        .renderingMode(.original)
                        .resizable()
                        .scaledToFit()
                        .frame(width: size, height: size)
                }
            } else if isProviderFallback {
                Image(systemName: "server.rack")
                    .font(.system(size: size * 0.82, weight: .medium))
                    .foregroundStyle(tintOverride ?? p.textSecondary)
                    .frame(width: size, height: size)
            } else {
                let ch = String((fallbackLabel.isEmpty ? brandKey : fallbackLabel).trimmingCharacters(in: .whitespaces).prefix(1)).uppercased()
                RoundedRectangle(cornerRadius: size * 0.28, style: .continuous)
                    .fill(p.bgSurface2)
                    .frame(width: size, height: size)
                    .overlay(
                        Text(ch.isEmpty ? "M" : ch)
                            .font(.system(size: max(8, size * 0.54), weight: .bold))
                            .foregroundStyle(tintOverride ?? p.textSecondary)
                    )
            }
        } else if let asset {
            let tileBg = scheme == .dark ? Color(rokHex: "#252529") : Color.white
            let strokeColor = scheme == .dark ? Color.white.opacity(0.11) : Color.black.opacity(0.08)
            ZStack {
                RoundedRectangle(cornerRadius: corner, style: .continuous)
                    .fill(tileBg)
                if asset.isMonochrome {
                    Image(asset.assetName)
                        .renderingMode(.template)
                        .resizable()
                        .scaledToFit()
                        .foregroundStyle(tintOverride ?? p.textPrimary)
                        .frame(width: size * 0.62, height: size * 0.62)
                } else {
                    Image(asset.assetName)
                        .renderingMode(.original)
                        .resizable()
                        .scaledToFit()
                        .frame(width: size * 0.62, height: size * 0.62)
                }
            }
            .frame(width: size, height: size)
            .clipShape(RoundedRectangle(cornerRadius: corner, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: corner, style: .continuous)
                    .stroke(strokeColor, lineWidth: 0.75)
            )
        } else {
            ZStack {
                RoundedRectangle(cornerRadius: corner, style: .continuous)
                    .fill(p.bgSurface2)
                if isProviderFallback {
                    Image(systemName: "server.rack")
                        .font(.system(size: size * 0.44, weight: .medium))
                        .foregroundStyle(tintOverride ?? p.textSecondary)
                } else {
                    let ch = String((fallbackLabel.isEmpty ? brandKey : fallbackLabel).trimmingCharacters(in: .whitespaces).prefix(1)).uppercased()
                    Text(ch.isEmpty ? "M" : ch)
                        .font(.system(size: max(9, size * 0.44), weight: .bold))
                        .foregroundStyle(tintOverride ?? p.textSecondary)
                }
            }
            .frame(width: size, height: size)
            .clipShape(RoundedRectangle(cornerRadius: corner, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: corner, style: .continuous)
                    .stroke(p.border.opacity(0.7), lineWidth: 0.75)
            )
        }
    }
}

/// Full-color official squircle brand logo tile matching Android ConnectorBrandTile & Web ConnectorIconTile.
public struct BrandLogoTile: View {
    public let id: String
    public var name: String = ""
    public var size: CGFloat = 34
    public var compactNeutral: Bool = false

    public init(id: String, name: String = "", size: CGFloat = 34, compactNeutral: Bool = false) {
        self.id = id
        self.name = name
        self.size = size
        self.compactNeutral = compactNeutral
    }

    private var normalizedKey: String {
        id.trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
            .replacingOccurrences(of: "_", with: "-")
            .replacingOccurrences(of: " ", with: "-")
    }

    public var body: some View {
        let key = normalizedKey
        let corner = size * 0.27
        if !connectorTileOverrideKeys.contains(key), resolveOfficialBrandAsset(brandKey: key) != nil {
            ModelBrandIcon(brandKey: key, fallbackLabel: name, size: size, framed: true)
        } else if compactNeutral && (key == "custom-oauth" || key == "demo") {
            let initial = String((name.isEmpty ? "C" : name).trimmingCharacters(in: .whitespaces).prefix(1)).uppercased()
            RoundedRectangle(cornerRadius: corner, style: .continuous)
                .fill(Color.secondary.opacity(0.14))
                .frame(width: size, height: size)
                .overlay(
                    Text(initial.isEmpty ? "C" : initial)
                        .font(.system(size: max(9, size * 0.52), weight: .bold))
                        .foregroundStyle(Color.secondary)
                )
        } else {
            let spec = resolveSpec(key: key)
            ZStack {
                RoundedRectangle(cornerRadius: corner, style: .continuous)
                    .fill(spec.background)
                brandGlyph(key: key)
                    .frame(width: size * 0.58, height: size * 0.58)
            }
            .frame(width: size, height: size)
            .clipShape(RoundedRectangle(cornerRadius: corner, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: corner, style: .continuous)
                    .stroke(
                        spec.isDark ? Color.white.opacity(0.16) : Color.black.opacity(0.08),
                        lineWidth: 0.75
                    )
            )
        }
    }

    private struct TileSpec {
        let background: AnyShapeStyle
        let isDark: Bool
    }

    private func solid(_ hex: String) -> AnyShapeStyle {
        AnyShapeStyle(Color(rokHex: hex))
    }

    private func grad(_ hex1: String, _ hex2: String) -> AnyShapeStyle {
        AnyShapeStyle(LinearGradient(colors: [Color(rokHex: hex1), Color(rokHex: hex2)], startPoint: .topLeading, endPoint: .bottomTrailing))
    }

    private func resolveSpec(key: String) -> TileSpec {
        switch key {
        case "openai", "openai-codex":
            return TileSpec(background: solid("#10A37F"), isDark: true)
        case "anthropic", "claude":
            return TileSpec(background: solid("#D97757"), isDark: true)
        case "google", "gemini", "gemini-cli", "gmail", "google-calendar", "calendar", "google-drive", "gdrive", "slack", "notion", "cloudflare", "airtable":
            return TileSpec(background: AnyShapeStyle(Color.white), isDark: false)
        case "github", "github-copilot", "vercel", "figma", "ollama", "supabase":
            return TileSpec(background: solid("#18181B"), isDark: true)
        case "qwen", "qwen-portal":
            return TileSpec(background: solid("#615CED"), isDark: true)
        case "deepseek":
            return TileSpec(background: solid("#4D6BFE"), isDark: true)
        case "xai", "grok":
            return TileSpec(background: solid("#09090B"), isDark: true)
        case "openrouter":
            return TileSpec(background: solid("#6366F1"), isDark: true)
        case "groq":
            return TileSpec(background: solid("#F55036"), isDark: true)
        case "moonshot", "kimi":
            return TileSpec(background: solid("#0F172A"), isDark: true)
        case "zhipu":
            return TileSpec(background: solid("#2563EB"), isDark: true)
        case "minimax":
            return TileSpec(background: solid("#E11D48"), isDark: true)
        case "siliconflow":
            return TileSpec(background: solid("#7C3AED"), isDark: true)
        case "lmstudio":
            return TileSpec(background: solid("#0284C7"), isDark: true)
        case "hunyuan":
            return TileSpec(background: solid("#0055E9"), isDark: true)
        case "doubao":
            return TileSpec(background: grad("#1E37FC", "#37E1BE"), isDark: true)
        case "wenxin":
            return TileSpec(background: grad("#0A51C3", "#23A4FB"), isDark: true)
        case "mistral":
            return TileSpec(background: grad("#FF8205", "#E10500"), isDark: true)
        case "demo", "custom-oauth":
            return TileSpec(background: solid("#18181B"), isDark: true)
        case "cua-driver", "cua", "desktop-cua", "computer":
            return TileSpec(background: grad("#2B7BFF", "#4F46E5"), isDark: true)
        case "aurora-theme":
            return TileSpec(background: grad("#06B6D4", "#6366F1"), isDark: true)
        case "prompt-templates":
            return TileSpec(background: solid("#F59E0B"), isDark: true)
        case "coding-workbench", "coding-agents":
            return TileSpec(background: grad("#1E293B", "#0F172A"), isDark: true)
        case "markdown-exporter", "markdown-export":
            return TileSpec(background: grad("#0EA5E9", "#2563EB"), isDark: true)
        case "webhook-automator", "webhook":
            return TileSpec(background: grad("#F59E0B", "#EA580C"), isDark: true)
        case "google-docs", "gdocs":
            return TileSpec(background: solid("#3B82F6"), isDark: true)
        case "google-sheets", "gsheets":
            return TileSpec(background: solid("#0F9D58"), isDark: true)
        case "outlook", "outlook-mail", "outlook-calendar":
            return TileSpec(background: solid("#0078D4"), isDark: true)
        case "discord":
            return TileSpec(background: solid("#5865F2"), isDark: true)
        case "linear":
            return TileSpec(background: solid("#5E6AD2"), isDark: true)
        case "stripe":
            return TileSpec(background: solid("#635BFF"), isDark: true)
        case "jira":
            return TileSpec(background: solid("#0052CC"), isDark: true)
        case "sentry":
            return TileSpec(background: solid("#362D59"), isDark: true)
        case "telegram":
            return TileSpec(background: grad("#37AEE2", "#1E96C8"), isDark: true)
        case "feishu", "lark":
            return TileSpec(background: grad("#00D6B9", "#3370FF"), isDark: true)
        case "mcp-git", "git":
            return TileSpec(background: solid("#F05032"), isDark: true)
        case "mcp-filesystem", "filesystem":
            return TileSpec(background: grad("#3B82F6", "#2563EB"), isDark: true)
        case "mcp-sqlite", "sqlite", "postgres", "postgresql":
            return TileSpec(background: solid("#0F80CC"), isDark: true)
        case "mcp-fetch", "fetch":
            return TileSpec(background: grad("#06B6D4", "#0E7490"), isDark: true)
        case "hubspot":
            return TileSpec(background: solid("#FF7A59"), isDark: true)
        case "salesforce":
            return TileSpec(background: solid("#00A1E0"), isDark: true)
        case "duckdb":
            return TileSpec(background: solid("#18181B"), isDark: true)
        default:
            let palettes: [(String, String)] = [
                ("#3B82F6", "#1D4ED8"),
                ("#6366F1", "#4338CA"),
                ("#10B981", "#047857"),
                ("#F59E0B", "#D97706"),
                ("#EC4899", "#BE185D"),
                ("#06B6D4", "#0E7490")
            ]
            let idx = abs((key + name).unicodeScalars.reduce(0) { $0 &+ Int($1.value) }) % palettes.count
            return TileSpec(background: grad(palettes[idx].0, palettes[idx].1), isDark: true)
        }
    }

    @ViewBuilder
    private func brandGlyph(key: String) -> some View {
        Canvas { ctx, sz in
            let w = sz.width
            let h = sz.height
            switch key {
            case "google", "gemini", "gemini-cli":
                var p = Path()
                p.move(to: CGPoint(x: w * 0.5, y: h * 0.06))
                p.addQuadCurve(to: CGPoint(x: w * 0.94, y: h * 0.5), control: CGPoint(x: w * 0.54, y: h * 0.46))
                p.addQuadCurve(to: CGPoint(x: w * 0.5, y: h * 0.94), control: CGPoint(x: w * 0.54, y: h * 0.54))
                p.addQuadCurve(to: CGPoint(x: w * 0.06, y: h * 0.5), control: CGPoint(x: w * 0.46, y: h * 0.54))
                p.addQuadCurve(to: CGPoint(x: w * 0.5, y: h * 0.06), control: CGPoint(x: w * 0.46, y: h * 0.46))
                p.closeSubpath()
                ctx.fill(p, with: .linearGradient(
                    Gradient(colors: [Color(rokHex: "#4285F4"), Color(rokHex: "#8B5CF6"), Color(rokHex: "#EC4899")]),
                    startPoint: .zero,
                    endPoint: CGPoint(x: w, y: h)
                ))

            case "openai", "openai-codex":
                let sw = max(1.4, w * 0.10)
                for i in 0..<6 {
                    let a = CGFloat(i) * (.pi / 3)
                    let cx = w * 0.5 + w * 0.19 * cos(a)
                    let cy = h * 0.5 + h * 0.19 * sin(a)
                    let r = w * 0.22
                    let rect = CGRect(x: cx - r, y: cy - r, width: r * 2, height: r * 2)
                    ctx.stroke(Path(ellipseIn: rect), with: .color(.white), lineWidth: sw)
                }
                let inner = CGRect(x: w * 0.37, y: h * 0.37, width: w * 0.26, height: h * 0.26)
                ctx.fill(Path(ellipseIn: inner), with: .color(Color(rokHex: "#10A37F")))
                ctx.stroke(Path(ellipseIn: inner), with: .color(.white), lineWidth: sw * 0.9)

            case "gmail":
                ctx.fill(Path(roundedRect: CGRect(x: w * 0.08, y: h * 0.22, width: w * 0.18, height: h * 0.58), cornerRadius: w * 0.05), with: .color(Color(rokHex: "#4285F4")))
                ctx.fill(Path(roundedRect: CGRect(x: w * 0.74, y: h * 0.22, width: w * 0.18, height: h * 0.58), cornerRadius: w * 0.05), with: .color(Color(rokHex: "#34A853")))
                var m = Path()
                m.move(to: CGPoint(x: w * 0.16, y: h * 0.28))
                m.addLine(to: CGPoint(x: w * 0.50, y: h * 0.54))
                m.addLine(to: CGPoint(x: w * 0.84, y: h * 0.28))
                ctx.stroke(m, with: .color(Color(rokHex: "#EA4335")), style: StrokeStyle(lineWidth: max(2, w * 0.15), lineCap: .round, lineJoin: .round))

            case "google-drive", "gdrive":
                var y = Path()
                y.move(to: CGPoint(x: w * 0.36, y: h * 0.12))
                y.addLine(to: CGPoint(x: w * 0.64, y: h * 0.12))
                y.addLine(to: CGPoint(x: w * 0.92, y: h * 0.62))
                y.addLine(to: CGPoint(x: w * 0.64, y: h * 0.62))
                y.closeSubpath()
                ctx.fill(y, with: .color(Color(rokHex: "#FBBC04")))

                var g = Path()
                g.move(to: CGPoint(x: w * 0.36, y: h * 0.12))
                g.addLine(to: CGPoint(x: w * 0.08, y: h * 0.62))
                g.addLine(to: CGPoint(x: w * 0.22, y: h * 0.86))
                g.addLine(to: CGPoint(x: w * 0.50, y: h * 0.36))
                g.closeSubpath()
                ctx.fill(g, with: .color(Color(rokHex: "#34A853")))

                var b = Path()
                b.move(to: CGPoint(x: w * 0.22, y: h * 0.86))
                b.addLine(to: CGPoint(x: w * 0.78, y: h * 0.86))
                b.addLine(to: CGPoint(x: w * 0.92, y: h * 0.62))
                b.addLine(to: CGPoint(x: w * 0.36, y: h * 0.62))
                b.closeSubpath()
                ctx.fill(b, with: .color(Color(rokHex: "#4285F4")))

            case "slack":
                let bar = w * 0.15
                let r = bar / 2
                ctx.fill(Path(roundedRect: CGRect(x: w * 0.33, y: h * 0.08, width: bar, height: h * 0.34), cornerRadius: r), with: .color(Color(rokHex: "#36C5F0")))
                ctx.fill(Path(roundedRect: CGRect(x: w * 0.08, y: h * 0.33, width: w * 0.34, height: bar), cornerRadius: r), with: .color(Color(rokHex: "#36C5F0")))
                ctx.fill(Path(roundedRect: CGRect(x: w * 0.58, y: h * 0.33, width: w * 0.34, height: bar), cornerRadius: r), with: .color(Color(rokHex: "#2EB67D")))
                ctx.fill(Path(roundedRect: CGRect(x: w * 0.52, y: h * 0.08, width: bar, height: h * 0.34), cornerRadius: r), with: .color(Color(rokHex: "#2EB67D")))
                ctx.fill(Path(roundedRect: CGRect(x: w * 0.52, y: h * 0.58, width: bar, height: h * 0.34), cornerRadius: r), with: .color(Color(rokHex: "#ECB22E")))
                ctx.fill(Path(roundedRect: CGRect(x: w * 0.58, y: h * 0.52, width: w * 0.34, height: bar), cornerRadius: r), with: .color(Color(rokHex: "#ECB22E")))
                ctx.fill(Path(roundedRect: CGRect(x: w * 0.08, y: h * 0.52, width: w * 0.34, height: bar), cornerRadius: r), with: .color(Color(rokHex: "#E01E5A")))
                ctx.fill(Path(roundedRect: CGRect(x: w * 0.33, y: h * 0.58, width: bar, height: h * 0.34), cornerRadius: r), with: .color(Color(rokHex: "#E01E5A")))

            case "figma":
                let r = w * 0.16
                let lx = w * 0.34
                let rx = w * 0.66
                ctx.fill(Path(ellipseIn: CGRect(x: lx - r, y: h * 0.22 - r, width: r * 2, height: r * 2)), with: .color(Color(rokHex: "#F24E1E")))
                ctx.fill(Path(ellipseIn: CGRect(x: rx - r, y: h * 0.22 - r, width: r * 2, height: r * 2)), with: .color(Color(rokHex: "#FF7262")))
                ctx.fill(Path(ellipseIn: CGRect(x: lx - r, y: h * 0.50 - r, width: r * 2, height: r * 2)), with: .color(Color(rokHex: "#A259FF")))
                ctx.fill(Path(ellipseIn: CGRect(x: rx - r, y: h * 0.50 - r, width: r * 2, height: r * 2)), with: .color(Color(rokHex: "#1ABCFE")))
                ctx.fill(Path(ellipseIn: CGRect(x: lx - r, y: h * 0.78 - r, width: r * 2, height: r * 2)), with: .color(Color(rokHex: "#0ACF83")))

            case "notion":
                let sw = max(1.4, w * 0.10)
                ctx.stroke(Path(roundedRect: CGRect(x: w * 0.14, y: h * 0.12, width: w * 0.72, height: h * 0.76), cornerRadius: w * 0.08), with: .color(Color(rokHex: "#18181B")), lineWidth: sw)
                var n = Path()
                n.move(to: CGPoint(x: w * 0.34, y: h * 0.72))
                n.addLine(to: CGPoint(x: w * 0.34, y: h * 0.28))
                n.addLine(to: CGPoint(x: w * 0.66, y: h * 0.72))
                n.addLine(to: CGPoint(x: w * 0.66, y: h * 0.28))
                ctx.stroke(n, with: .color(Color(rokHex: "#18181B")), style: StrokeStyle(lineWidth: sw * 1.1, lineCap: .round, lineJoin: .round))

            case "cloudflare":
                ctx.fill(Path(ellipseIn: CGRect(x: w * 0.22, y: h * 0.28, width: w * 0.46, height: h * 0.46)), with: .color(Color(rokHex: "#F38020")))
                ctx.fill(Path(ellipseIn: CGRect(x: w * 0.08, y: h * 0.40, width: w * 0.34, height: h * 0.34)), with: .color(Color(rokHex: "#F38020")))
                ctx.fill(Path(ellipseIn: CGRect(x: w * 0.54, y: h * 0.40, width: w * 0.36, height: h * 0.36)), with: .color(Color(rokHex: "#FAAE40")))
                ctx.fill(Path(CGRect(x: w * 0.22, y: h * 0.52, width: w * 0.54, height: h * 0.22)), with: .color(Color(rokHex: "#F38020")))

            case "coding-workbench", "coding-agents":
                let sw = max(1.8, w * 0.13)
                var chev = Path()
                chev.move(to: CGPoint(x: w * 0.14, y: h * 0.24))
                chev.addLine(to: CGPoint(x: w * 0.44, y: h * 0.52))
                chev.addLine(to: CGPoint(x: w * 0.14, y: h * 0.80))
                ctx.stroke(chev, with: .color(Color(rokHex: "#38BDF8")), style: StrokeStyle(lineWidth: sw, lineCap: .round, lineJoin: .round))
                var under = Path()
                under.move(to: CGPoint(x: w * 0.50, y: h * 0.80))
                under.addLine(to: CGPoint(x: w * 0.86, y: h * 0.80))
                ctx.stroke(under, with: .color(Color(rokHex: "#F8FAFC")), style: StrokeStyle(lineWidth: sw, lineCap: .round, lineJoin: .round))

            default:
                break
            }
        }
        .overlay {
            overlaySymbol(key: normalizedKey)
        }
    }

    @ViewBuilder
    private func overlaySymbol(key: String) -> some View {
        let handledCanvas = ["google", "gemini", "gemini-cli", "openai", "openai-codex", "gmail", "google-drive", "gdrive", "slack", "figma", "notion", "cloudflare", "coding-workbench", "coding-agents"].contains(key)
        if !handledCanvas {
            let fg: Color = ["google-calendar", "calendar", "airtable"].contains(key) ? Color(rokHex: "#2563EB") : .white
            if let sym = resolvedSymbol(key: key) {
                Image(systemName: sym)
                    .font(.system(size: size * 0.44, weight: .semibold))
                    .foregroundStyle(fg)
            } else {
                Text(String((name.isEmpty ? id : name).prefix(2)).uppercased())
                    .font(.system(size: size * 0.36, weight: .bold))
                    .foregroundStyle(fg)
            }
        }
    }

    private func resolvedSymbol(key: String) -> String? {
        switch key {
        case "anthropic", "claude": return "a.square.fill"
        case "github", "github-copilot": return "chevron.left.forwardslash.chevron.right"
        case "qwen", "qwen-portal": return "hexagon.fill"
        case "deepseek": return "water.waves"
        case "xai", "grok": return "xmark"
        case "openrouter": return "point.3.connected.trianglepath.dotted"
        case "groq": return "bolt.fill"
        case "ollama": return "hare.fill"
        case "moonshot", "kimi": return "moon.stars.fill"
        case "zhipu": return "z.square.fill"
        case "minimax": return "waveform.path.ecg"
        case "siliconflow": return "cpu.fill"
        case "lmstudio", "demo", "custom-oauth": return "key.fill"
        case "cua-driver", "cua", "desktop-cua", "computer": return "desktopcomputer"
        case "google-calendar", "calendar": return "calendar"
        case "google-docs", "gdocs": return "doc.text.fill"
        case "google-sheets", "gsheets": return "tablecells.fill"
        case "outlook", "outlook-mail", "outlook-calendar": return "envelope.fill"
        case "discord": return "bubble.left.and.bubble.right.fill"
        case "telegram": return "paperplane.fill"
        case "feishu", "lark": return "bird.fill"
        case "linear": return "line.diagonal"
        case "jira": return "checklist"
        case "sentry": return "exclamationmark.triangle.fill"
        case "stripe": return "creditcard.fill"
        case "supabase": return "bolt.fill"
        case "vercel": return "triangle.fill"
        case "mcp-git", "git": return "arrow.triangle.branch"
        case "mcp-filesystem", "filesystem": return "folder.fill"
        case "mcp-sqlite", "sqlite", "postgres", "postgresql": return "cylinder.split.1x2.fill"
        case "mcp-fetch", "fetch": return "globe"
        case "hubspot", "salesforce": return "cloud.fill"
        case "aurora-theme": return "sparkles"
        case "prompt-templates": return "doc.richtext"
        case "coding-workbench", "coding-agents": return "terminal.fill"
        case "markdown-exporter", "markdown-export": return "arrow.down.doc.fill"
        case "webhook-automator", "webhook": return "bolt.fill"
        default: return nil
        }
    }
}
