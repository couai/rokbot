import CryptoKit
import Foundation
import SwiftUI

public enum Hashing {
    public static func sha256Hex(_ input: String) -> String {
        let digest = SHA256.hash(data: Data(input.utf8))
        return digest.map { String(format: "%02x", $0) }.joined()
    }

    /// Picks a deterministic avatar color from `RokBotAvatarPalette.colors` by hashing `agentId`.
    public static func avatarColor(for agentId: String) -> Color {
        var hash: UInt64 = 14695981039346656037
        for byte in agentId.utf8 {
            hash ^= UInt64(byte)
            hash &*= 1099511628211
        }
        let colors = RokBotAvatarPalette.colors
        return colors[Int(hash % UInt64(colors.count))]
    }

    /// Extracts fallback glyph (`UX_SPEC` §1.1): first character for CJK names,
    /// otherwise uppercased initials of the first two words.
    public static func avatarInitials(for name: String) -> String {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let first = trimmed.first else { return "R" }
        if isCJK(first) {
            return String(first)
        }
        let words = trimmed.split { $0.isWhitespace || $0 == "-" || $0 == "_" }
        if words.count >= 2, let a = words[0].first, let b = words[1].first {
            return String([a, b]).uppercased()
        }
        return String(trimmed.prefix(2)).uppercased()
    }

    private static func isCJK(_ ch: Character) -> Bool {
        for scalar in ch.unicodeScalars {
            switch scalar.value {
            case 0x4E00...0x9FFF, 0x3400...0x4DBF, 0x3040...0x30FF, 0xAC00...0xD7AF:
                return true
            default:
                continue
            }
        }
        return false
    }
}
