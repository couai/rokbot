package dev.rokbot.design.tokens

import androidx.compose.ui.graphics.Color

/**
 * Compatibility extensions over the `@rokbot/design-tokens` generated [RokBotColors]
 * preserving glass surface & stroke properties without modifying `RokBotTokens.kt`.
 */
val RokBotColors.glassSurface: Color
    get() = if (isDark) surfaceElevated else Color(0xFFFFFFFF)

val RokBotColors.glassStroke: Color
    get() = hairlineRing
