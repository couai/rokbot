import Foundation

public enum RokBotError: Error, Sendable, Equatable, LocalizedError {
    case invalidURL(String)
    case unauthorized(String)
    case httpStatus(Int, String)
    case network(String)
    case invalidResponse(String)
    case validation(String)
    case fileTooLarge(String)
    case cancelled

    public var isUnauthorized: Bool {
        if case .unauthorized = self { return true }
        if case .httpStatus(401, _) = self { return true }
        return false
    }

    /// Permanent HTTP errors that must halt automatic retries (`UX_SPEC` §9.3).
    public var isPermanentSendFailure: Bool {
        switch self {
        case .httpStatus(let code, _):
            return code == 400 || code == 403 || code == 404 || code == 413
        case .validation, .fileTooLarge, .invalidURL:
            return true
        default:
            return false
        }
    }

    public var statusCode: Int? {
        switch self {
        case .unauthorized: return 401
        case .httpStatus(let code, _): return code
        default: return nil
        }
    }

    public var errorDescription: String? {
        switch self {
        case .invalidURL(let msg): return msg
        case .unauthorized(let msg): return msg.isEmpty ? L10n.t("登录凭据无效或已过期", "Unauthorized or expired token") : msg
        case .httpStatus(let code, let msg): return msg.isEmpty ? "HTTP \(code)" : msg
        case .network(let msg): return msg
        case .invalidResponse(let msg): return msg
        case .validation(let msg): return msg
        case .fileTooLarge(let msg): return msg
        case .cancelled: return L10n.t("已取消", "Cancelled")
        }
    }

    /// Parses the Host error envelope (`API_CONTRACT` §0.3):
    /// `error` string, or `error.error` string, then `message`, then status default.
    public static func fromResponse(status: Int, data: Data) -> RokBotError {
        let message = extractMessage(from: data) ?? defaultMessage(for: status)
        if status == 401 {
            return .unauthorized(message)
        }
        return .httpStatus(status, message)
    }

    public static func extractMessage(from data: Data) -> String? {
        guard !data.isEmpty, let json = try? JSONValue.decode(data) else { return nil }
        if let s = json["error"]?.text { return s }
        if let nested = json["error"]?["error"]?.text { return nested }
        if let msg = json["message"]?.text { return msg }
        return nil
    }

    public static func defaultMessage(for status: Int) -> String {
        switch status {
        case 400: return L10n.t("请求参数无效", "Invalid request")
        case 401: return L10n.t("未授权，请重新配对", "Unauthorized, please pair again")
        case 403: return L10n.t("没有操作权限", "Permission denied")
        case 404: return L10n.t("资源不存在", "Not found")
        case 409: return L10n.t("请求冲突", "Conflict")
        case 413: return L10n.t("内容过大", "Payload too large")
        case 415: return L10n.t("不支持的媒体类型", "Unsupported media type")
        case 429: return L10n.t("请求过于频繁，请稍后再试", "Rate limited, try again later")
        case 502, 503: return L10n.t("Host 暂不可用", "Host unavailable")
        default: return "HTTP \(status)"
        }
    }
}
