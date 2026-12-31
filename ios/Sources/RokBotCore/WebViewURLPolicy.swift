import Foundation

/// Navigation and external handoff URL policy helpers for in-app WKWebViews.
public enum WebViewURLPolicy {
    /// Returns `true` only when `url` is `about:blank` or matches `pairedOrigin`'s exact
    /// HTTP/HTTPS origin (`scheme`, `host`, and effective `port`).
    public static func isAllowedNavigation(url: URL?, pairedOrigin: URL?) -> Bool {
        guard let url else { return false }
        let scheme = url.scheme?.lowercased() ?? ""

        if scheme == "about" {
            return url.absoluteString.lowercased() == "about:blank"
        }

        guard scheme == "http" || scheme == "https",
              let pairedOrigin,
              let originScheme = pairedOrigin.scheme?.lowercased(),
              originScheme == "http" || originScheme == "https",
              scheme == originScheme,
              let host = url.host?.lowercased(), !host.isEmpty,
              let originHost = pairedOrigin.host?.lowercased(), !originHost.isEmpty,
              host == originHost else {
            return false
        }

        // Reject URLs carrying embedded userinfo (e.g., user@host phishing syntax).
        if url.user != nil || url.password != nil {
            return false
        }

        return effectivePort(for: url, scheme: scheme) == effectivePort(for: pairedOrigin, scheme: originScheme)
    }

    /// Strips any `ticket` query parameter before handing a URL off outside the app (e.g. Safari).
    public static func externalSanitizedURL(_ url: URL) -> URL {
        guard var comps = URLComponents(url: url, resolvingAgainstBaseURL: true),
              let items = comps.queryItems,
              items.contains(where: { $0.name.lowercased() == "ticket" }) else {
            return url
        }
        let filtered = items.filter { $0.name.lowercased() != "ticket" }
        comps.queryItems = filtered.isEmpty ? nil : filtered
        return comps.url ?? url
    }

    private static func effectivePort(for url: URL, scheme: String) -> Int {
        if let port = url.port {
            return port
        }
        return scheme == "https" ? 443 : 80
    }
}
