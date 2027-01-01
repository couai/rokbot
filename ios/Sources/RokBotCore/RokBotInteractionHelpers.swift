// Extracted from RokBotTokens.swift so @rokbot/design-tokens can regenerate RokBotTokens.swift cleanly.
import Foundation
import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

public extension RokBotPalette {
    var glassStroke: Color {
        isDark ? Color(rokHex: "#FCFCFC26") : Color(rokHex: "#14141416")
    }
}

// MARK: - 14 Canonical Organic Avatar Shapes

public enum RokBotAvatarShapeCatalog {
    public static let defaultShape = "blob"

    /// Canonical 20 distinct organic avatar silhouette IDs + legacy tile alias matching Android & Web.
    public static let canonicalShapeIds: [String] = [
        "blob", "cloud", "square", "sparkle", "clover", "heart", "flower",
        "teardrop", "tablet", "wedge", "house", "star", "hex",
        "squircle", "pebble", "shield", "gem", "dome", "leaf", "egg",
        "tile"
    ]

    /// Normalizes legacy/alias shape keys into one of the canonical shape IDs.
    /// Maps `"circle"` -> `"blob"`, `"rounded"` -> `"tile"`, `"hexagon"` / `"octagon"` -> `"hex"`.
    public static func normalizeShapeKey(_ raw: String?) -> String {
        guard let raw else { return defaultShape }
        switch raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "blob", "circle": return "blob"
        case "cloud": return "cloud"
        case "square": return "square"
        case "sparkle": return "sparkle"
        case "clover": return "clover"
        case "heart": return "heart"
        case "flower": return "flower"
        case "teardrop", "drop": return "teardrop"
        case "tablet", "pill": return "tablet"
        case "wedge", "triangle": return "wedge"
        case "house", "home": return "house"
        case "star": return "star"
        case "hex", "hexagon", "octagon": return "hex"
        case "squircle": return "squircle"
        case "pebble": return "pebble"
        case "shield": return "shield"
        case "gem", "crystal": return "gem"
        case "dome", "arch": return "dome"
        case "leaf": return "leaf"
        case "egg": return "egg"
        case "tile", "rounded": return "tile"
        default: return defaultShape
        }
    }

    public static func resolveShapeKey(agentId: String, rawShape: String?) -> String {
        let trimmed = rawShape?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !trimmed.isEmpty {
            return normalizeShapeKey(trimmed)
        }
        let defaults = ["blob", "cloud", "hex", "heart"]
        var hash: UInt64 = 14695981039346656037
        for b in agentId.utf8 {
            hash ^= UInt64(b)
            hash &*= 1099511628211
        }
        return defaults[Int(hash % UInt64(defaults.count))]
    }

    /// Official 0..100 design-box SVG path data for all 14 canonical organic silhouettes.
    public static let svgPaths: [String: String] = [
        "blob": "M95.81 49.91L95.59 54.41L94.93 58.86L93.84 63.24L92.32 67.48L90.39 71.55L88.08 75.41L85.39 79.03L82.37 82.37L79.03 85.39L75.41 88.08L71.55 90.39L67.48 92.32L63.24 93.84L58.86 94.93L54.41 95.59L49.91 95.81L45.41 95.59L40.96 94.93L36.59 93.84L32.34 92.32L28.27 90.39L24.41 88.08L20.79 85.39L17.45 82.37L14.43 79.03L11.75 75.41L9.43 71.55L7.5 67.48L5.98 63.24L4.89 58.86L4.23 54.41L4.01 49.91L4.23 45.41L4.89 40.96L5.98 36.59L7.5 32.34L9.43 28.27L11.75 24.41L14.43 20.79L17.45 17.45L20.79 14.43L24.41 11.75L28.27 9.43L32.34 7.5L36.59 5.98L40.96 4.89L45.41 4.23L49.91 4.01L54.41 4.23L58.86 4.89L63.24 5.98L67.48 7.5L71.55 9.43L75.41 11.75L79.03 14.43L82.37 17.45L85.39 20.79L88.08 24.41L90.39 28.27L92.32 32.34L93.84 36.59L94.93 40.96L95.59 45.41L95.81 49.91Z",
        "cloud": "M99.81 49.91L99.64 53.17L98.75 57.64L98 60.13L96.84 62.49L94.39 66.32L93.22 67.85L92.32 68.8L87.93 72.53L85.85 73.92L79.83 76.85L76.45 77.88L74.78 79.81L73.64 80.84L70.52 83.54L68.39 85.03L63.23 87.51L61.77 88.1L59.76 88.7L57.7 89.07L53.55 89.47L50.43 89.51L48.88 89.35L46.33 88.86L41.94 87.41L40.75 88.08L38.32 89.05L36.47 89.51L33.3 90.01L30.74 90.11L28.84 89.97L26.97 89.64L24.54 88.97L21.65 87.76L18.93 86.19L16.42 84.29L14.17 82.1L12.2 79.64L10.56 76.96L9.29 74.08L8.74 72.27L8.25 69.78L7.92 66.66L7.88 64.8L8.06 62.91L8.63 60.39L10.21 56.2L10.75 55.07L10.86 54.53L9.8 51.49L9.24 48.85L8.86 42.31L8.92 40.64L9.33 37.89L11.25 31.47L11.93 29.93L12.77 28.47L14.93 25.19L15.9 23.81L17.78 21.73L22.04 18.13L24.35 16.59L29.84 14.07L32.4 13.2L33.99 12.86L39.27 12.2L41.88 12.11L44.97 12.41L50.39 13.57L53.37 12.24L54.93 11.77L58.69 11.1L61.47 10.9L64.22 11.11L66.39 11.57L69.01 12.43L71.5 13.62L72.93 14.46L74.74 15.74L76.82 17.56L77.98 18.74L80.02 21.34L81.42 23.71L82.11 25.21L82.77 26.04L85.68 27.34L88.34 29.05L92.2 32.39L94.37 34.82L96.19 37.51L97.84 41.03L99.39 46.67L99.81 49.91Z",
        "square": "M0.1 32.08L0.32 30.38L0.89 28.47L1.58 26.99L2.1 26.34L7.22 20.72L8.83 19.72L11.88 18.27L62.24 4.54L64.36 4.32L65.37 4.36L67.27 4.75L68.17 5.1L69.84 6.09L70.62 6.74L72.07 8.34L73.37 10.35L98.27 62.47L99.19 64.76L99.48 65.81L99.72 67.75L99.49 69.44L98.64 72.12L97.72 73.48L92.61 79.1L90.98 80.1L87.95 81.55L37.58 95.29L35.46 95.5L34.45 95.46L32.55 95.07L31.66 94.72L29.98 93.73L28.46 92.33L27.08 90.53L25.86 88.32L1.55 37.36L1.03 36.18L0.34 34.01L0.1 32.08Z",
        "sparkle": "M49.4 98.45L47.06 97.31L44.75 95.66L43.61 94.66L41.63 92.61L39.08 89.41L36.61 85.65L34.24 81.37L32.74 78.25L30.62 73.19L27.1 72.48L23.38 71.58L18.25 69.99L13.69 68.15L11 66.79L8.6 65.35L5.95 63.36L4.98 62.47L3.49 60.82L2.58 59.48L1.07 56.5L0.57 55.01L0.35 53.64L0.35 52.3L0.58 50.97L1.02 49.68L2.65 46.29L3.61 44.96L10.17 37.59L12.39 35.66L16.96 32.51L20.62 30.66L24.23 29.31L25.2 23.11L26.27 19.37L27.66 16.24L29.1 13.56L30.58 11.32L37.28 3.81L38.19 3.01L39.16 2.35L42.18 0.66L43.51 0.25L44.9 0.08L46.35 0.16L47.86 0.48L51.18 1.65L52.35 2.24L54.66 3.8L55.8 4.75L58.02 6.98L61.2 11.02L64.32 16.07L66.52 20.34L69.2 26.61L75.41 27.95L78.61 28.83L81.71 29.86L85.78 31.49L90.36 33.89L91.72 34.77L94.13 36.65L95.52 38.02L96.59 39.33L97.35 40.51L98.76 43.32L99.19 44.57L99.43 45.81L99.48 47.04L99.36 48.25L99.12 49.22L97.19 53.45L95.96 55.12L89.73 62.1L87.62 63.98L84.36 66.32L82.69 67.37L79.05 69.18L75.59 70.48L75 74.67L74.46 77.32L73.68 80.05L72.56 82.78L70.47 86.68L69.74 87.81L63.09 95.39L61.3 97.02L58.3 98.81L56.98 99.36L55.6 99.65L54.17 99.69L52.7 99.5L49.4 98.45Z",
        "clover": "M66.21 86.89L63.76 86.45L61.69 85.87L59.51 88.3L57.81 89.85L54.35 92.12L52.27 93.17L50.02 93.96L46.82 94.58L44.3 94.72L41.71 94.56L39.09 94.12L35.61 93.09L33.05 92L30.58 90.66L28.21 89.08L25.99 87.28L23.31 84.59L21.54 82.38L20 80.05L18.72 77.62L17.69 75.12L16.95 72.59L16.49 70.07L16.31 67.58L16.42 65.15L16.66 63.59L16.94 62.81L14.33 61.06L11.66 58.72L9.84 56.76L7.73 53.92L6.39 51.66L4.83 48.48L4.15 46.81L3.16 43.42L2.76 40.86L2.68 37.52L3.13 34.31L4.51 30.07L5.48 27.91L6.29 26.56L7.71 24.71L12.94 18.86L14.68 17.31L16.65 16.01L20.77 13.92L23.04 13.16L25.44 12.69L27.92 12.49L30.47 12.59L34.43 13.05L38.13 13.95L40.31 11.52L41.41 10.46L43.26 9.06L46.15 7.33L48.29 6.36L50.58 5.66L53 5.24L55.53 5.1L58.98 5.37L62.47 6.15L65.93 7.43L68.44 8.69L70.84 10.19L73.83 12.54L76.51 15.23L78.28 17.44L79.82 19.77L81.1 22.2L82.13 24.7L82.88 27.23L83.33 29.75L83.51 32.24L83.4 34.67L83.17 36.23L82.88 37.01L84.79 38.23L86.86 39.89L88.17 41.1L89.98 43.06L91.6 45.17L93.02 47.4L95.35 52.18L96.46 55.56L96.96 58.11L97.17 61.47L96.85 64.73L96.27 67.05L95.32 69.75L94.7 71.21L93.54 73.26L92.11 75.11L86.88 80.96L84.51 82.97L83.17 83.81L79.78 85.59L78.31 86.19L76 86.85L74.39 87.14L71.9 87.33L69.35 87.24L66.21 86.89Z",
        "heart": "M86.86 49.91L76.3 75.62L75.3 77.37L72.65 81.21L71.57 82.32L67.94 85.3L66.61 86.13L65.18 86.77L61.25 88.21L59.73 88.56L57.11 88.76L52.96 88.61L51.42 88.39L49.91 88L47.01 86.8L16.39 71.68L13.83 70.12L10.9 67.9L8.66 65.75L6.25 62.85L4.53 60.18L3.11 57.32L1.39 53.09L0.53 49.91L0.1 46.65L0.15 43.36L0.66 38.76L1.43 35.55L2.71 32.5L5.05 28.51L6.54 26.36L8.29 24.41L12.35 21.08L14.95 19.25L16.63 18.32L18.39 17.56L23.65 15.69L26.58 14.99L29.56 14.66L35.21 14.42L37.93 14.62L40.05 14.96L42.98 12.49L45.3 10.91L47.29 9.87L51 8.35L53.81 7.46L56.13 7.01L59.08 6.75L62.07 6.82L65.62 7.32L70.3 8.57L73.69 9.95L76.38 11.4L79.41 13.48L82.17 15.92L84.61 18.67L86.04 20.66L86.99 22.22L88.58 25.52L89.93 29.52L90.61 33.05L90.76 36.05L90.65 37.85L90.12 40.81L88.92 44.78L86.86 49.91Z",
        "flower": "M3.81 54.61L2.31 51.61L1.44 49.34L0.89 47.05L0.69 44.8L0.82 42.61L1.28 40.53L2.56 37.19L3.53 35.3L4.83 33.61L11.62 26.11L13.4 24.8L16.38 23.01L16.89 20.9L17.29 19.87L18.53 17.11L19.59 15.2L20.24 14.35L26.97 6.82L27.75 6.1L29.49 4.9L33.68 2.83L34.69 2.51L36.84 2.1L39.1 2.02L41.44 2.27L43.83 2.86L47.12 3.98L49.35 5.02L50.44 5.67L52.56 7.22L54.56 9.13L56.39 11.44L57.37 13.07L59.58 11.41L61.81 10.3L64.15 9.65L66.56 9.42L67.77 9.45L70.19 9.77L71.38 10.06L73.73 10.87L75.97 11.98L77.27 12.78L80.08 14.98L82.47 17.64L83.95 19.9L84.54 21L85.49 23.31L86.11 25.69L86.37 28.14L86.21 30.61L85.59 33.06L85.07 34.27L84.27 35.65L86.38 36.41L87.72 37.05L90.13 38.55L92.2 40.27L93.12 41.19L94.72 43.15L96.01 45.21L97.99 49.34L98.7 51.63L98.93 52.77L99.14 55.03L99 57.21L98.54 59.29L97.27 62.63L96.29 64.52L94.99 66.21L88.2 73.71L86.42 75.02L83.44 76.81L82.93 78.92L82.53 79.95L81.29 82.71L80.23 84.62L79.58 85.47L73.57 92.22L72.07 93.72L71.23 94.36L67.12 96.59L66.15 96.99L64.07 97.56L62.98 97.72L60.72 97.8L58.38 97.55L56 96.96L52.7 95.84L50.47 94.8L49.38 94.15L47.26 92.6L45.26 90.69L43.44 88.39L42.45 86.76L40.25 88.41L38.01 89.53L35.67 90.17L33.26 90.4L30.84 90.25L29.63 90.05L27.26 89.4L26.1 88.95L23.85 87.85L21.57 86.37L18.89 84L16.67 81.21L15.29 78.82L14.34 76.52L13.98 75.33L13.54 72.91L13.46 71.68L13.61 69.22L14.23 66.76L14.75 65.55L15.55 64.17L13.44 63.41L12.1 62.77L10.85 62.05L8.62 60.44L6.71 58.63L5.87 57.66L5.1 56.67L3.81 54.61Z",
        "teardrop": "M10.49 57.85L10.64 53.2L11.1 49.66L11.46 47.85L19.37 18.78L20.17 16.2L20.92 14.27L21.95 12.15L23.54 9.64L25 7.95L26.41 6.7L28.34 5.49L30.07 4.76L31.95 4.27L33.98 4.08L36.35 4.15L39.43 4.68L42.35 5.56L44.86 6.54L72.34 18.64L73.96 19.49L76.99 21.37L80.75 24.14L83.28 26.42L86.6 30.16L89.22 33.75L91.62 37.95L93.47 42.34L94.73 46.44L95.66 51L96.03 55.58L95.96 59.77L95.46 64.22L94.43 68.57L93.18 72.41L91.51 76.1L89.49 79.74L87.31 82.88L84.95 85.73L81.64 89L78.34 91.64L74.92 93.88L70.71 96.04L67.47 97.33L62.67 98.71L58.26 99.46L54.68 99.72L50.9 99.67L47.02 99.29L43.13 98.52L39 97.29L35.2 95.75L31.27 93.66L27.83 91.34L24.29 88.46L21.08 85.14L18.46 81.79L15.9 77.82L14.46 74.98L12.71 70.47L11.49 66.21L10.68 61.27L10.49 57.85Z",
        "tablet": "M99.47 49.91L98.78 53.76L97.67 57.47L96.16 61.02L94.29 64.33L92.1 67.39L89.62 70.14L86.91 72.58L84.01 74.69L82.51 75.61L79.42 77.19L77.86 77.86L74.69 78.93L42.39 87.71L40.76 88.05L37.37 88.49L33.89 88.59L30.33 88.34L26.76 87.69L23.21 86.66L19.75 85.23L16.41 83.41L14.81 82.36L11.78 79.97L9.02 77.24L6.56 74.19L4.45 70.87L3.54 69.12L2.03 65.47L1.43 63.58L0.56 59.73L0.14 55.8L0.17 51.86L0.64 47.98L1.54 44.19L2.15 42.35L3.66 38.81L5.53 35.49L7.73 32.44L8.93 31.02L11.53 28.42L14.34 26.15L15.81 25.14L18.85 23.38L21.97 21.97L25.13 20.9L57.43 12.11L59.07 11.77L62.45 11.33L65.93 11.23L69.49 11.49L73.07 12.13L76.61 13.16L80.08 14.59L83.41 16.41L86.56 18.61L89.46 21.18L92.08 24.07L94.36 27.26L96.28 30.71L97.8 34.35L98.88 38.15L99.53 42.05L99.73 45.99L99.47 49.91Z",
        "wedge": "M20.83 80.61L21.15 74.71L24.85 38.54L25.25 35.41L26 31.54L26.84 28.47L27.69 26.12L28.85 23.72L29.77 22.24L31.13 20.54L32.54 19.24L34.07 18.22L36.04 17.37L38.01 16.92L39.76 16.8L42.04 16.95L44.58 17.44L46.9 18.16L49.76 19.33L52.33 20.6L54.97 22.1L87.1 43.07L91.02 45.79L93.59 47.9L95.71 50.05L98.01 53.15L99.05 55.35L99.74 57.91L99.79 60.61L99.58 62.03L98.69 64.75L97.63 66.85L96.2 69L94.42 71.17L92.35 73.33L90.53 75.01L87.99 77.14L82.89 80.85L80.33 82.52L74.77 85.79L68.81 88.85L65.76 90.26L59.64 92.8L53.71 94.85L50.36 95.83L44.97 97.07L41.82 97.58L38.81 97.86L35.97 97.9L33.35 97.7L31 97.24L28.28 96.24L26 94.8L24.92 93.82L23.31 91.7L22.56 90.29L21.64 87.58L21.22 85.8L20.95 83.84L20.83 80.61Z",
        "house": "M10.49 50.91L10.61 48.7L11 46.55L11.69 44.45L12.92 41.66L24.19 21.17L25.41 19.32L30.75 13.31L32.25 12.03L33.07 11.53L35.66 10.2L37.49 9.7L39.51 9.58L41.7 9.83L44.61 10.6L46.95 11.38L71.14 21L73.41 22.14L75.5 23.44L77.43 24.92L79.2 26.57L81.55 29.36L82.91 31.44L83.89 33.23L98.1 62.95L99.05 65.29L99.57 67.41L99.66 68.39L99.53 70.16L98.71 72.99L97.9 74.45L92.68 80.32L91.2 81.43L88.14 82.95L86.03 83.69L40.49 96.12L38.24 96.56L37.17 96.63L35.13 96.49L33.24 95.97L31.49 95.05L30.67 94.45L29.14 92.96L27.75 91.08L27.1 89.99L12.35 59.08L11.46 56.68L10.86 54.33L10.49 50.91Z",
        "star": "M20.98 20.87L20.98 16.41L21.15 15.17L22.58 11.79L23.16 10.82L28.96 4.35L29.86 3.7L32.67 2.3L33.77 2L34.95 1.88L36.17 1.95L37.41 2.2L40.59 3.28L41.76 3.91L42.88 4.74L43.94 5.78L51.92 14.78L52.98 15.81L54.15 16.66L55.39 17.31L56.68 17.75L57.98 17.98L59.53 17.87L60.73 17.39L69.95 12.56L71.16 12.08L72.4 11.84L73.67 11.83L74.93 12.03L76.17 12.42L77.36 12.98L78.48 13.71L79.51 14.56L80.43 15.54L81.21 16.62L81.83 17.77L82.28 18.99L82.52 20.26L82.54 21.55L82.31 22.85L79.5 33.02L79.34 33.98L79.36 34.73L79.63 36.01L80.11 37.26L80.8 38.46L81.67 39.57L82.72 40.56L83.92 41.42L94.17 47.59L95.38 48.44L96.41 49.39L97.24 50.43L97.9 51.53L99.26 54.46L99.57 55.67L99.69 56.86L99.62 58.02L99.36 59.12L98.66 60.97L98.21 62L97.58 62.91L92.54 68.57L91.73 69.35L88.58 71.31L87.42 71.72L82.99 72.49L78.01 72.81L78.84 78.95L78.84 83.41L78.68 84.65L77.24 88.03L76.66 89L70.86 95.47L69.97 96.12L67.15 97.52L66.05 97.82L64.88 97.94L63.66 97.88L62.41 97.62L59.23 96.54L58.06 95.92L56.94 95.08L55.88 94.04L47.91 85.04L46.85 84.01L45.68 83.17L44.43 82.52L43.14 82.07L41.84 81.84L40.29 81.95L39.09 82.43L29.87 87.26L28.66 87.75L27.42 87.99L26.15 88L24.9 87.8L23.66 87.4L22.47 86.84L21.34 86.12L20.31 85.26L19.39 84.28L18.61 83.2L17.99 82.05L17.54 80.83L17.3 79.56L17.28 78.27L17.51 76.98L20.32 66.81L20.48 65.84L20.46 65.09L20.19 63.81L19.71 62.56L19.02 61.37L18.15 60.25L17.1 59.26L15.9 58.41L5.66 52.23L4.44 51.39L3.42 50.43L2.58 49.39L1.06 46.55L0.56 45.36L0.25 44.15L0.14 42.96L0.2 41.8L0.46 40.7L1.61 37.83L2.24 36.92L7.28 31.25L8.1 30.48L11.24 28.52L12.4 28.1L16.83 27.34L21.81 27.01L20.98 20.87Z",
        "hex": "M1.65 43.87L1.93 41.52L2.26 40.39L3.55 37.19L4.17 36.11L21.59 14.29L27.84 7.26L29.73 5.73L32.79 4.11L33.86 3.68L36.19 3.18L38.76 3.19L41.57 3.71L72.81 11.94L75.45 13.07L76.66 13.78L78.92 15.5L79.85 16.42L81.52 18.53L83.08 21.25L96.53 49.46L97.59 52.16L97.92 53.46L98.11 54.72L98.1 57.14L97.56 59.43L96.75 61.53L96.27 62.63L94.9 64.75L78.24 85.53L71.98 92.56L70.1 94.09L67.03 95.71L65.96 96.15L63.63 96.64L61.06 96.63L58.25 96.12L27.01 87.88L25.66 87.36L23.16 86.04L20.91 84.32L19.97 83.4L18.31 81.29L16.75 78.58L3.97 51.78L2.7 49L2.24 47.66L1.71 45.1L1.65 43.87Z",
        "squircle": "M50 6C82 6 94 18 94 50C94 82 82 94 50 94C18 94 6 82 6 50C6 18 18 6 50 6Z",
        "pebble": "M46 10C74 8 92 24 91 50C90 76 72 91 46 90C20 89 8 73 9 50C10 26 20 12 46 10Z",
        "shield": "M50 6C68 6 83 12 90 21C92 48 84 74 50 95C16 74 8 48 10 21C17 12 32 6 50 6Z",
        "gem": "M50 4C56 4 62 7 66 12L89 39C94 45 94 55 89 61L66 88C62 93 56 96 50 96C44 96 38 93 34 88L11 61C6 55 6 45 11 39L34 12C38 7 44 4 50 4Z",
        "dome": "M50 8C77 8 92 26 92 54L92 75C92 86 84 92 72 92L28 92C16 92 8 86 8 75L8 54C8 26 23 8 50 8Z",
        "leaf": "M16 78C10 48 22 20 52 10C68 5 84 6 90 12C94 28 92 54 78 72C62 92 32 94 16 78Z",
        "egg": "M50 6C70 6 88 30 89 56C90 80 73 94 50 94C27 94 10 80 11 56C12 30 30 6 50 6Z",
        "tile": "M50 8C82 8 92 18 92 50C92 82 82 92 50 92C18 92 8 82 8 50C8 18 18 8 50 8Z",
    ]
}

// MARK: - 12 Canonical Named Colors & AvatarHelpers (Tailwind Hex Compatible)

public struct AvatarColorSwatch: Sendable, Identifiable, Hashable {
    public let id: String
    public let labelZh: String
    public let labelEn: String
    public let hex: String
    public let darkHex: String
    public let legacyHexAliases: [String]

    public var color: Color { Color(rokHex: hex) }
    public var darkColor: Color { Color(rokHex: darkHex) }

    public init(id: String, labelZh: String, labelEn: String, hex: String, darkHex: String? = nil, legacyHexAliases: [String] = []) {
        self.id = id
        self.labelZh = labelZh
        self.labelEn = labelEn
        self.hex = hex
        self.darkHex = darkHex ?? hex
        self.legacyHexAliases = legacyHexAliases
    }
}

public enum AvatarHelpers {
    /// Canonical 12 named RokBot avatar colors with Tailwind hex compatibility.
    public static let allPalette: [AvatarColorSwatch] = [
        AvatarColorSwatch(id: "black", labelZh: "曜黑", labelEn: "Black", hex: "#141414", darkHex: "#FFFFFF", legacyHexAliases: ["#141414", "#000000", "#111827"]),
        AvatarColorSwatch(id: "brown", labelZh: "暖棕", labelEn: "Brown", hex: "#936439", darkHex: "#A27952", legacyHexAliases: ["#936439", "#A27952", "#92400E"]),
        AvatarColorSwatch(id: "red", labelZh: "绯红", labelEn: "Red", hex: "#FF263C", darkHex: "#FF3E51", legacyHexAliases: ["#FF263C", "#FF3E51", "#EF4444", "#DC2626"]),
        AvatarColorSwatch(id: "vermilion", labelZh: "朱红", labelEn: "Vermilion", hex: "#FF4F28", darkHex: "#FF6442", legacyHexAliases: ["#FF4F28", "#FF6442", "#F97316"]),
        AvatarColorSwatch(id: "orange", labelZh: "暖橙", labelEn: "Orange", hex: "#FF6700", darkHex: "#FF781C", legacyHexAliases: ["#FF6700", "#FF781C", "#F59E0B", "#EA580C"]),
        AvatarColorSwatch(id: "yellow", labelZh: "琥珀黄", labelEn: "Yellow", hex: "#FF9800", darkHex: "#FFA31C", legacyHexAliases: ["#FF9800", "#FFA31C", "#FFD400", "#FFD91C", "#EAB308", "#FACC15"]),
        AvatarColorSwatch(id: "green", labelZh: "翠绿", labelEn: "Green", hex: "#00C972", darkHex: "#00C972", legacyHexAliases: ["#00C972", "#10B981", "#059669"]),
        AvatarColorSwatch(id: "teal", labelZh: "青碧", labelEn: "Teal", hex: "#00BCA6", darkHex: "#1CC3B0", legacyHexAliases: ["#00BCA6", "#1CC3B0", "#06B6D4", "#0891B2"]),
        AvatarColorSwatch(id: "blue", labelZh: "海蓝", labelEn: "Blue", hex: "#1084FE", darkHex: "#2A92FE", legacyHexAliases: ["#1084FE", "#2A92FE", "#3B82F6", "#2563EB"]),
        AvatarColorSwatch(id: "purple", labelZh: "星紫", labelEn: "Purple", hex: "#9159FE", darkHex: "#9159FE", legacyHexAliases: ["#9159FE", "#8B5CF6", "#7C3AED"]),
        AvatarColorSwatch(id: "pink", labelZh: "玫红", labelEn: "Pink", hex: "#FF309B", darkHex: "#FF47A6", legacyHexAliases: ["#FF309B", "#FF47A6", "#EC4899", "#DB2777"]),
        AvatarColorSwatch(id: "gray", labelZh: "岩灰", labelEn: "Gray", hex: "#777777", darkHex: "#B7B7B7", legacyHexAliases: ["#777777", "#B7B7B7", "#6B7280", "#64748B"]),
    ]

    public static let canonicalColorIds: [String] = allPalette.map(\.id)

    public static let namedColorHexes: [String: String] = [
        "black": "#141414",
        "brown": "#936439",
        "red": "#FF263C",
        "vermilion": "#FF4F28",
        "orange": "#FF6700",
        "yellow": "#FF9800",
        "lemon": "#FFD400",
        "green": "#00C972",
        "emerald": "#00C972",
        "teal": "#00BCA6",
        "cyan": "#00BCA6",
        "blue": "#1084FE",
        "purple": "#9159FE",
        "violet": "#9159FE",
        "pink": "#FF309B",
        "magenta": "#FF309B",
        "gray": "#777777",
        "grey": "#777777",
    ]

    private static let nameAliases: [String: String] = [
        "violet": "purple",
        "magenta": "pink",
        "cyan": "teal",
        "emerald": "green",
        "lemon": "yellow",
        "grey": "gray",
    ]

    private static let hexToCanonicalId: [String: String] = {
        var map: [String: String] = [:]
        for swatch in allPalette {
            map[swatch.hex.uppercased()] = swatch.id
            for alias in swatch.legacyHexAliases {
                map[alias.uppercased()] = swatch.id
            }
        }
        return map
    }()

    /// Resolves any named color, canonical hex, or Tailwind hex to its canonical 12-color ID.
    public static func canonicalColorId(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let cleaned = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleaned.isEmpty else { return nil }
        let lower = cleaned.lowercased()
        if allPalette.contains(where: { $0.id == lower }) { return lower }
        if let mapped = nameAliases[lower] { return mapped }
        if cleaned.hasPrefix("#") {
            let upper = cleaned.uppercased()
            if let hit = hexToCanonicalId[upper] { return hit }
            // Support 8-digit #FFRRGGBB
            if upper.count == 9, upper.hasPrefix("#FF") {
                let rgb = "#" + String(upper.dropFirst(3))
                if let hit = hexToCanonicalId[rgb] { return hit }
            }
        }
        return nil
    }

    public static func swatch(for raw: String?) -> AvatarColorSwatch? {
        guard let id = canonicalColorId(raw) else { return nil }
        return allPalette.first { $0.id == id }
    }

    public static func parseRGB(_ raw: String?) -> (r: Double, g: Double, b: Double)? {
        guard let raw else { return nil }
        let cleaned = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleaned.isEmpty else { return nil }
        let hexSource: String
        if let named = namedColorHexes[cleaned.lowercased()] {
            hexSource = named
        } else if cleaned.hasPrefix("#") {
            hexSource = cleaned
        } else {
            return nil
        }
        let hex = String(hexSource.dropFirst())
        var value: UInt64 = 0
        guard Scanner(string: hex).scanHexInt64(&value) else { return nil }
        switch hex.count {
        case 6:
            return (
                Double((value >> 16) & 0xFF) / 255.0,
                Double((value >> 8) & 0xFF) / 255.0,
                Double(value & 0xFF) / 255.0
            )
        case 8:
            // Android uses #AARRGGBB; handle #FFRRGGBB cleanly
            if hex.uppercased().hasPrefix("FF") {
                return (
                    Double((value >> 16) & 0xFF) / 255.0,
                    Double((value >> 8) & 0xFF) / 255.0,
                    Double(value & 0xFF) / 255.0
                )
            }
            return (
                Double((value >> 24) & 0xFF) / 255.0,
                Double((value >> 16) & 0xFF) / 255.0,
                Double((value >> 8) & 0xFF) / 255.0
            )
        case 3:
            let r = (value >> 8) & 0xF
            let g = (value >> 4) & 0xF
            let b = value & 0xF
            return (Double(r * 17) / 255.0, Double(g * 17) / 255.0, Double(b * 17) / 255.0)
        default:
            return nil
        }
    }

    public static func parseColor(_ raw: String?) -> Color? {
        guard let rgb = parseRGB(raw) else { return nil }
        return Color(.sRGB, red: rgb.r, green: rgb.g, blue: rgb.b, opacity: 1.0)
    }

    public static func colorFor(agentId: String) -> Color {
        let vibrant: [String] = [
            "#1084FE", "#9159FE", "#00BCA6", "#FF6700", "#FF309B", "#00C972", "#FF263C"
        ]
        guard !agentId.isEmpty else { return Color(rokHex: vibrant[0]) }
        var hash: UInt64 = 14695981039346656037
        for byte in agentId.utf8 {
            hash ^= UInt64(byte)
            hash &*= 1099511628211
        }
        return Color(rokHex: vibrant[Int(hash % UInt64(vibrant.count))])
    }
}

// MARK: - 10-Hue BotHueTokens (`botColorInChat` & Group `AuthorTint`)

public struct BotHuePair: Sendable, Equatable {
    public let id: String
    public let strongHex: String
    public let onSolidHex: String
    public let paleHex: String

    public var strong: Color { Color(rokHex: strongHex) }
    public var onSolid: Color { Color(rokHex: onSolidHex) }
    public var pale: Color { Color(rokHex: paleHex) }

    public init(id: String, strongHex: String, onSolidHex: String, paleHex: String) {
        self.id = id
        self.strongHex = strongHex
        self.onSolidHex = onSolidHex
        self.paleHex = paleHex
    }
}

public struct BotTint: Sendable, Equatable {
    public let hueId: String
    public let strong: Color
    public let onSolid: Color
    public let pale: Color
    public let enabled: Bool

    public init(hueId: String, strong: Color, onSolid: Color, pale: Color, enabled: Bool) {
        self.hueId = hueId
        self.strong = strong
        self.onSolid = onSolid
        self.pale = pale
        self.enabled = enabled
    }

    public static let disabled: BotTint = {
        let pair = BotHueTokens.forHue("blue", isDark: false)
        return BotTint(hueId: pair.id, strong: pair.strong, onSolid: pair.onSolid, pale: pair.pale, enabled: false)
    }()
}

public enum BotHueTokens {
    public static let hueOrder: [String] = [
        "gray", "blue", "red", "orange", "yellow", "green", "cyan", "purple", "magenta", "brown"
    ]

    public static let lightPalette: [String: BotHuePair] = [
        "gray":    BotHuePair(id: "gray",    strongHex: "#4B5563", onSolidHex: "#FFFFFF", paleHex: "#4B556318"),
        "blue":    BotHuePair(id: "blue",    strongHex: "#0070E0", onSolidHex: "#FFFFFF", paleHex: "#1084FE1A"),
        "red":     BotHuePair(id: "red",     strongHex: "#D91E36", onSolidHex: "#FFFFFF", paleHex: "#FF263C1A"),
        "orange":  BotHuePair(id: "orange",  strongHex: "#C84E00", onSolidHex: "#FFFFFF", paleHex: "#FF67001A"),
        "yellow":  BotHuePair(id: "yellow",  strongHex: "#E5A100", onSolidHex: "#111111", paleHex: "#FF980022"),
        "green":   BotHuePair(id: "green",   strongHex: "#00864B", onSolidHex: "#FFFFFF", paleHex: "#00C9721A"),
        "cyan":    BotHuePair(id: "cyan",    strongHex: "#007D70", onSolidHex: "#FFFFFF", paleHex: "#00BCA61A"),
        "purple":  BotHuePair(id: "purple",  strongHex: "#6D39E8", onSolidHex: "#FFFFFF", paleHex: "#9159FE1A"),
        "magenta": BotHuePair(id: "magenta", strongHex: "#C91873", onSolidHex: "#FFFFFF", paleHex: "#FF309B1A"),
        "brown":   BotHuePair(id: "brown",   strongHex: "#7A4F28", onSolidHex: "#FFFFFF", paleHex: "#9364391A"),
    ]

    public static let darkPalette: [String: BotHuePair] = [
        "gray":    BotHuePair(id: "gray",    strongHex: "#9CA3AF", onSolidHex: "#111111", paleHex: "#9CA3AF26"),
        "blue":    BotHuePair(id: "blue",    strongHex: "#2A92FE", onSolidHex: "#0A0A0C", paleHex: "#2A92FE26"),
        "red":     BotHuePair(id: "red",     strongHex: "#FF4D61", onSolidHex: "#0A0A0C", paleHex: "#FF3E5126"),
        "orange":  BotHuePair(id: "orange",  strongHex: "#FF8533", onSolidHex: "#111111", paleHex: "#FF781C26"),
        "yellow":  BotHuePair(id: "yellow",  strongHex: "#FFC107", onSolidHex: "#111111", paleHex: "#FFA31C26"),
        "green":   BotHuePair(id: "green",   strongHex: "#1AD982", onSolidHex: "#0A0A0C", paleHex: "#00C97226"),
        "cyan":    BotHuePair(id: "cyan",    strongHex: "#22D3C0", onSolidHex: "#0A0A0C", paleHex: "#1CC3B026"),
        "purple":  BotHuePair(id: "purple",  strongHex: "#A678FF", onSolidHex: "#0A0A0C", paleHex: "#9159FE26"),
        "magenta": BotHuePair(id: "magenta", strongHex: "#FF5CAE", onSolidHex: "#0A0A0C", paleHex: "#FF47A626"),
        "brown":   BotHuePair(id: "brown",   strongHex: "#C08E62", onSolidHex: "#111111", paleHex: "#A2795226"),
    ]

    public static func resolveHueId(_ rawColor: String?, fallbackAgentId: String = "") -> String {
        if let canonical = AvatarHelpers.canonicalColorId(rawColor) {
            switch canonical {
            case "black", "gray": return "gray"
            case "brown": return "brown"
            case "red", "vermilion": return "red"
            case "orange": return "orange"
            case "yellow": return "yellow"
            case "green": return "green"
            case "teal": return "cyan"
            case "blue": return "blue"
            case "purple": return "purple"
            case "pink": return "magenta"
            default: return "blue"
            }
        }
        if let rgb = AvatarHelpers.parseRGB(rawColor) {
            return nearestHueByRGB(r: rgb.r, g: rgb.g, b: rgb.b)
        }
        if !fallbackAgentId.isEmpty {
            var hash: Int = 0
            for scalar in fallbackAgentId.unicodeScalars {
                hash = hash &* 31 &+ Int(scalar.value)
            }
            let chromatic = ["blue", "purple", "magenta", "orange", "green", "cyan", "red", "yellow", "brown"]
            return chromatic[abs(hash) % chromatic.count]
        }
        return "blue"
    }

    public static func forHue(_ hueId: String, isDark: Bool) -> BotHuePair {
        let map = isDark ? darkPalette : lightPalette
        let key: String
        switch hueId.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "violet": key = "purple"
        case "pink": key = "magenta"
        case "teal": key = "cyan"
        case "emerald": key = "green"
        case "lemon": key = "yellow"
        case "vermilion": key = "red"
        case "grey", "black": key = "gray"
        default: key = hueId.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        }
        return map[key] ?? map["blue"]!
    }

    public static func forColor(_ rawColor: String?, isDark: Bool, fallbackAgentId: String = "") -> BotHuePair {
        forHue(resolveHueId(rawColor, fallbackAgentId: fallbackAgentId), isDark: isDark)
    }

    public static func forAgent(_ agent: AgentSummary?, isDark: Bool) -> BotHuePair {
        guard let agent else { return forHue("blue", isDark: isDark) }
        return forColor(agent.avatarColor, isDark: isDark, fallbackAgentId: agent.id)
    }

    private static func nearestHueByRGB(r: Double, g: Double, b: Double) -> String {
        let maxC = max(r, g, b)
        let minC = min(r, g, b)
        let delta = maxC - minC
        let saturation = maxC == 0 ? 0 : delta / maxC
        if saturation < 0.16 || maxC < 0.14 { return "gray" }
        var hueDeg: Double
        if delta == 0 {
            hueDeg = 0
        } else if maxC == r {
            hueDeg = 60.0 * (((g - b) / delta).truncatingRemainder(dividingBy: 6.0))
        } else if maxC == g {
            hueDeg = 60.0 * (((b - r) / delta) + 2.0)
        } else {
            hueDeg = 60.0 * (((r - g) / delta) + 4.0)
        }
        if hueDeg < 0 { hueDeg += 360.0 }

        if hueDeg >= 15 && hueDeg <= 42 && maxC < 0.68 { return "brown" }
        if hueDeg < 14 || hueDeg >= 342 { return "red" }
        if hueDeg < 42 { return "orange" }
        if hueDeg < 70 { return "yellow" }
        if hueDeg < 160 { return "green" }
        if hueDeg < 198 { return "cyan" }
        if hueDeg < 252 { return "blue" }
        if hueDeg < 296 { return "purple" }
        return "magenta"
    }
}

// MARK: - Circular Avatar Crop Geometry (256x256 PNG Export)

public struct AvatarCropBounds: Sendable, Equatable {
    public let left: Int
    public let top: Int
    public let right: Int
    public let bottom: Int

    public var width: Int { right - left }
    public var height: Int { bottom - top }

    public init(left: Int, top: Int, right: Int, bottom: Int) {
        self.left = left
        self.top = top
        self.right = right
        self.bottom = bottom
    }

    public var cgRect: CGRect {
        CGRect(x: left, y: top, width: width, height: height)
    }
}

public enum AvatarCropMath {
    public static let maxSourceBytes: Int = 25 * 1024 * 1024
    public static let maxUploadBytes: Int = 5 * 1024 * 1024
    public static let outputSizePx: Int = 256
    public static let decodeMaxEdgePx: Int = 2048
    public static let minZoom: CGFloat = 1.0
    public static let maxZoom: CGFloat = 5.0

    public static func clampZoom(_ zoom: CGFloat) -> CGFloat {
        min(max(zoom, minZoom), maxZoom)
    }

    public static func maxPanOffsets(
        imageWidth: Int,
        imageHeight: Int,
        zoom: CGFloat,
        viewportSize: CGFloat
    ) -> (maxX: CGFloat, maxY: CGFloat) {
        guard imageWidth > 0, imageHeight > 0, viewportSize > 0 else { return (0, 0) }
        let z = clampZoom(zoom)
        let baseScale = viewportSize / CGFloat(min(imageWidth, imageHeight))
        let displayedW = CGFloat(imageWidth) * baseScale * z
        let displayedH = CGFloat(imageHeight) * baseScale * z
        let maxX = max(0, (displayedW - viewportSize) / 2.0)
        let maxY = max(0, (displayedH - viewportSize) / 2.0)
        return (maxX, maxY)
    }

    public static func clampPose(
        imageWidth: Int,
        imageHeight: Int,
        zoom: CGFloat,
        offsetX: CGFloat,
        offsetY: CGFloat,
        viewportSize: CGFloat
    ) -> (zoom: CGFloat, offsetX: CGFloat, offsetY: CGFloat) {
        let z = clampZoom(zoom)
        let limits = maxPanOffsets(imageWidth: imageWidth, imageHeight: imageHeight, zoom: z, viewportSize: viewportSize)
        return (
            z,
            min(max(offsetX, -limits.maxX), limits.maxX),
            min(max(offsetY, -limits.maxY), limits.maxY)
        )
    }

    public static func rubberBandValue(
        _ raw: CGFloat,
        min minVal: CGFloat,
        max maxVal: CGFloat,
        band: CGFloat = 56.0
    ) -> CGFloat {
        guard band > 0 else { return min(Swift.max(raw, minVal), maxVal) }
        if raw < minVal {
            let excess = minVal - raw
            return minVal - (excess * band) / (excess + band)
        }
        if raw > maxVal {
            let excess = raw - maxVal
            return maxVal + (excess * band) / (excess + band)
        }
        return raw
    }

    public static func rubberBandPose(
        imageWidth: Int,
        imageHeight: Int,
        zoom: CGFloat,
        offsetX: CGFloat,
        offsetY: CGFloat,
        viewportSize: CGFloat
    ) -> (zoom: CGFloat, offsetX: CGFloat, offsetY: CGFloat) {
        let z = rubberBandValue(zoom, min: minZoom, max: maxZoom, band: 0.45)
        let clampedZ = clampZoom(z)
        let limits = maxPanOffsets(imageWidth: imageWidth, imageHeight: imageHeight, zoom: clampedZ, viewportSize: viewportSize)
        return (
            Swift.min(Swift.max(z, minZoom * 0.78), maxZoom * 1.18),
            rubberBandValue(offsetX, min: -limits.maxX, max: limits.maxX, band: 52.0),
            rubberBandValue(offsetY, min: -limits.maxY, max: limits.maxY, band: 52.0)
        )
    }

    public static func focalZoomPose(
        imageWidth: Int,
        imageHeight: Int,
        currentZoom: CGFloat,
        currentOffsetX: CGFloat,
        currentOffsetY: CGFloat,
        targetZoom: CGFloat,
        focalX: CGFloat,
        focalY: CGFloat,
        viewportSize: CGFloat,
        allowRubberBand: Bool = false
    ) -> (zoom: CGFloat, offsetX: CGFloat, offsetY: CGFloat) {
        let safeCurrentZoom = max(0.001, currentZoom)
        let boundedZoom = allowRubberBand
            ? Swift.min(Swift.max(rubberBandValue(targetZoom, min: minZoom, max: maxZoom, band: 0.45), minZoom * 0.78), maxZoom * 1.18)
            : clampZoom(targetZoom)
        let ratio = boundedZoom / safeCurrentZoom
        let rawOffsetX = focalX - (focalX - currentOffsetX) * ratio
        let rawOffsetY = focalY - (focalY - currentOffsetY) * ratio
        if allowRubberBand {
            let limits = maxPanOffsets(imageWidth: imageWidth, imageHeight: imageHeight, zoom: clampZoom(boundedZoom), viewportSize: viewportSize)
            return (
                boundedZoom,
                rubberBandValue(rawOffsetX, min: -limits.maxX, max: limits.maxX, band: 52.0),
                rubberBandValue(rawOffsetY, min: -limits.maxY, max: limits.maxY, band: 52.0)
            )
        }
        return clampPose(
            imageWidth: imageWidth,
            imageHeight: imageHeight,
            zoom: boundedZoom,
            offsetX: rawOffsetX,
            offsetY: rawOffsetY,
            viewportSize: viewportSize
        )
    }

    public static func nextDoubleTapZoom(currentZoom: CGFloat) -> CGFloat {
        currentZoom < 1.5 ? 2.0 : minZoom
    }

    public static func didSnapToBaseZoom(
        previousZoom: CGFloat,
        newZoom: CGFloat,
        tolerance: CGFloat = 0.03
    ) -> Bool {
        abs(newZoom - minZoom) <= tolerance && abs(previousZoom - minZoom) > tolerance
    }

    public static func zoomPercentageText(_ zoom: CGFloat) -> String {
        "\(Int((max(0.1, zoom) * 100.0).rounded()))%"
    }

    public static func computeSourceCropBounds(
        imageWidth: Int,
        imageHeight: Int,
        zoom: CGFloat,
        offsetX: CGFloat,
        offsetY: CGFloat,
        viewportSize: CGFloat
    ) -> AvatarCropBounds {
        guard imageWidth > 0, imageHeight > 0, viewportSize > 0 else {
            return AvatarCropBounds(left: 0, top: 0, right: max(1, imageWidth), bottom: max(1, imageHeight))
        }
        let pose = clampPose(
            imageWidth: imageWidth,
            imageHeight: imageHeight,
            zoom: zoom,
            offsetX: offsetX,
            offsetY: offsetY,
            viewportSize: viewportSize
        )
        let minEdge = CGFloat(min(imageWidth, imageHeight))
        let baseScale = viewportSize / minEdge
        let totalScale = baseScale * pose.zoom
        let sideF = min(max(viewportSize / totalScale, 1.0), minEdge)
        let centerX = (CGFloat(imageWidth) / 2.0) - (pose.offsetX / totalScale)
        let centerY = (CGFloat(imageHeight) / 2.0) - (pose.offsetY / totalScale)
        let side = min(max(Int(sideF.rounded()), 1), min(imageWidth, imageHeight))
        let left = min(max(Int((centerX - CGFloat(side) / 2.0).rounded()), 0), max(0, imageWidth - side))
        let top = min(max(Int((centerY - CGFloat(side) / 2.0).rounded()), 0), max(0, imageHeight - side))
        return AvatarCropBounds(left: left, top: top, right: left + side, bottom: top + side)
    }
}

// MARK: - RokBotHaptics (Gated on hapticsEnabled)

public enum RokBotHapticPreset: String, Sendable, Equatable {
    case heavyClick
    case lightClick
    case tick
    case detent
    case confirm
    case reject
}

@MainActor
public enum RokBotHaptics {
    public static let defaultsKey = "rokbot.hapticsEnabled"

    /// Overrideable backing store for testing; defaults to `UserDefaults.standard`.
    public static var defaults: UserDefaults = .standard

    /// Diagnostics for unit testing haptic gating on macOS/iOS.
    public private(set) static var lastTriggeredPreset: RokBotHapticPreset?
    public private(set) static var triggerCount: Int = 0

    public static var isEnabled: Bool {
        get {
            if defaults.object(forKey: defaultsKey) == nil { return true }
            return defaults.bool(forKey: defaultsKey)
        }
        set {
            defaults.set(newValue, forKey: defaultsKey)
        }
    }

    public static func resetDiagnostics() {
        lastTriggeredPreset = nil
        triggerCount = 0
    }

    public static func heavyClick() { trigger(.heavyClick) }
    public static func longPressTrigger() { trigger(.heavyClick) }
    public static func lightClick() { trigger(.lightClick) }
    public static func emojiPop() { trigger(.lightClick) }
    public static func menuSelect() { trigger(.lightClick) }
    public static func tick() { trigger(.tick) }
    public static func selection() { trigger(.tick) }
    public static func detent() { trigger(.detent) }
    public static func swipeThreshold() { trigger(.tick) }
    public static func switchToggle() { trigger(.tick) }
    public static func bellToggle() { trigger(.tick) }
    public static func confirm() { trigger(.confirm) }
    public static func reject() { trigger(.reject) }

    public static func trigger(_ preset: RokBotHapticPreset) {
        guard isEnabled else { return }
        lastTriggeredPreset = preset
        triggerCount += 1
#if canImport(UIKit)
        switch preset {
        case .heavyClick:
            UIImpactFeedbackGenerator(style: .heavy).impactOccurred()
        case .lightClick:
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
        case .tick:
            UISelectionFeedbackGenerator().selectionChanged()
        case .detent:
            UIImpactFeedbackGenerator(style: .rigid).impactOccurred(intensity: 0.72)
        case .confirm:
            UINotificationFeedbackGenerator().notificationOccurred(.success)
        case .reject:
            UINotificationFeedbackGenerator().notificationOccurred(.error)
        }
#endif
    }
}

// MARK: - Phase B Interaction Math Helpers

/// `[0.4, 0.86, 1.0]` swipe-action icon scale curve with armed pop.
public enum RokBotSwipeCurve {
    public static func iconScale(progress: CGFloat, armed: Bool = false) -> CGFloat {
        if armed { return 1.12 }
        let t = min(1.0, max(0.0, progress))
        if t <= 0.5 {
            return 0.4 + (0.86 - 0.4) * (t / 0.5)
        }
        return 0.86 + (1.0 - 0.86) * ((t - 0.5) / 0.5)
    }
}

/// Pure drag-to-toggle fraction, detent threshold, and release target helpers for `RokBotSwitch`.
public enum RokBotSwitchMath {
    public static func dragFraction(
        isInitiallyOn: Bool,
        translationX: CGFloat,
        restTravel: CGFloat = 22.0
    ) -> CGFloat {
        guard restTravel > 0 else { return isInitiallyOn ? 1.0 : 0.0 }
        let base: CGFloat = isInitiallyOn ? 1.0 : 0.0
        return min(1.0, max(0.0, base + translationX / restTravel))
    }

    /// Returns the new boolean side if `fraction` crossed the `0.5` midpoint relative to `previousIsOn`.
    public static func crossedMidpoint(previousIsOn: Bool, fraction: CGFloat) -> Bool? {
        let clamped = min(1.0, max(0.0, fraction))
        let nextIsOn = clamped >= 0.5
        return nextIsOn != previousIsOn ? nextIsOn : nil
    }

    public static func resolvedTargetState(
        isInitiallyOn: Bool,
        dragFraction: CGFloat?,
        translationX: CGFloat,
        predictedEndTranslationX: CGFloat,
        restTravel: CGFloat = 22.0
    ) -> Bool {
        guard let dragFraction, abs(translationX) >= 4 else {
            return !isInitiallyOn
        }
        let base: CGFloat = isInitiallyOn ? 1.0 : 0.0
        let predicted = base + (restTravel > 0 ? predictedEndTranslationX / restTravel : 0)
        if abs(predictedEndTranslationX - translationX) > 12 {
            return predicted >= 0.5
        }
        return dragFraction >= 0.5
    }
}

/// Pure GPU scale collapse math (`restSize -> 64pt`) synced to any keyboard height (`height > 0 ? 1 : 0`).
public enum RokBotAvatarCollapseMath {
    public static func keyboardProgress(forKeyboardHeight height: CGFloat) -> CGFloat {
        height > 0 ? 1.0 : 0.0
    }

    public static func scaleFactor(
        restSize: CGFloat,
        collapsedSize: CGFloat = 64.0,
        progress: CGFloat
    ) -> CGFloat {
        guard restSize > 0 else { return 1.0 }
        let p = min(1.0, max(0.0, progress))
        let targetScale = min(1.0, max(0.1, collapsedSize / restSize))
        return 1.0 - (1.0 - targetScale) * p
    }

    public static func containerHeight(
        restSize: CGFloat,
        collapsedSize: CGFloat = 64.0,
        progress: CGFloat
    ) -> CGFloat {
        guard restSize > 0 else { return collapsedSize }
        let p = min(1.0, max(0.0, progress))
        return restSize - (restSize - min(restSize, collapsedSize)) * p
    }
}

/// Desktop-parity chat transcript bottom clearance rules:
/// permanently reserves one floating-suggestions-strip height above the composer dock
/// so toggling suggestions never shifts the transcript, while the living Bot activity row
/// occupies normal flow height directly above that clearance.
public enum ChatTranscriptLayoutRules {
    /// `36pt` floating suggestions strip + `4pt` dock gap + `8pt` breathing clearance.
    public static let floatingBottomClearancePt: CGFloat = 48.0
    /// Matches `LazyVStack`'s `.padding(.bottom, 12)` in `ChatView.swift`.
    public static let transcriptStackBottomPaddingPt: CGFloat = 12.0

    public static func computeTranscriptTailHeight(
        measuredDockHeight: CGFloat,
        isMultiSelect: Bool,
        hasFloatingOverlay: Bool = false,
        showActivityIndicator: Bool = false
    ) -> CGFloat {
        if isMultiSelect {
            return 16.0
        }
        return max(92.0, measuredDockHeight + (floatingBottomClearancePt - transcriptStackBottomPaddingPt))
    }

    public static func computeJumpFabBottomPadding(
        measuredDockHeight: CGFloat,
        hasFloatingOverlay: Bool
    ) -> CGFloat {
        measuredDockHeight + (hasFloatingOverlay ? floatingBottomClearancePt : 12.0)
    }

    public static let jumpToBottomMinOverflowPt: CGFloat = 60.0
    public static let jumpToBottomThresholdPt: CGFloat = 220.0

    public static func shouldShowJumpToBottom(
        contentHeight: CGFloat,
        viewportHeight: CGFloat,
        contentOffsetY: CGFloat,
        bottomInset: CGFloat = 0
    ) -> Bool {
        guard contentHeight > viewportHeight + jumpToBottomMinOverflowPt else {
            return false
        }
        let distanceFromBottom = max(0, contentHeight + bottomInset - viewportHeight - contentOffsetY)
        return distanceFromBottom > jumpToBottomThresholdPt
    }
}

/// Copies sensitive secrets to the system clipboard with `localOnly = true` and a short expiration
/// so Universal Clipboard (Handoff) never syncs secrets across devices and clipboard history auto-expires.
public enum RokBotSensitiveClipboard {
    public static let defaultExpirationInterval: TimeInterval = 120

    public struct CopyPayload: Equatable, Sendable {
        public let value: String
        public let localOnly: Bool
        public let expirationDate: Date

        public init(value: String, localOnly: Bool, expirationDate: Date) {
            self.value = value
            self.localOnly = localOnly
            self.expirationDate = expirationDate
        }
    }

    public static func makePayload(
        secret: String,
        now: Date = Date(),
        expirationInterval: TimeInterval = defaultExpirationInterval
    ) -> CopyPayload {
        CopyPayload(
            value: secret,
            localOnly: true,
            expirationDate: now.addingTimeInterval(expirationInterval)
        )
    }

    @MainActor
    package static var onCopyForTesting: ((CopyPayload) -> Void)?

    @MainActor
    public static func copySecret(
        _ secret: String,
        now: Date = Date(),
        expirationInterval: TimeInterval = defaultExpirationInterval
    ) {
        let payload = makePayload(secret: secret, now: now, expirationInterval: expirationInterval)
        onCopyForTesting?(payload)
#if os(iOS) && canImport(UIKit)
        UIPasteboard.general.setItems(
            [[UIPasteboard.typeAutomatic: payload.value]],
            options: [
                .localOnly: payload.localOnly,
                .expirationDate: payload.expirationDate,
            ]
        )
#endif
    }
}
