package dev.rokbot.app.ui.connectors

import androidx.annotation.DrawableRes
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Hub
import androidx.compose.material3.Icon
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.rokbot.app.R
import dev.rokbot.app.ui.theme.RokBotPalette

internal data class OfficialBrandAsset(
    @DrawableRes val resId: Int,
    val isMonochrome: Boolean
)

internal val ALL_OFFICIAL_BRAND_RES_IDS: Map<String, Int> = mapOf(
    "ai302" to R.drawable.ic_model_brand_ai302,
    "aihubmix" to R.drawable.ic_model_brand_aihubmix,
    "anthropic" to R.drawable.ic_model_brand_anthropic,
    "antigravity" to R.drawable.ic_model_brand_antigravity,
    "azure" to R.drawable.ic_model_brand_azure,
    "baiducloud" to R.drawable.ic_model_brand_baiducloud,
    "bailian" to R.drawable.ic_model_brand_bailian,
    "bedrock" to R.drawable.ic_model_brand_bedrock,
    "cerebras" to R.drawable.ic_model_brand_cerebras,
    "claude" to R.drawable.ic_model_brand_claude,
    "cloudflare" to R.drawable.ic_model_brand_cloudflare,
    "cohere" to R.drawable.ic_model_brand_cohere,
    "cursor" to R.drawable.ic_model_brand_cursor,
    "deepseek" to R.drawable.ic_model_brand_deepseek,
    "doubao" to R.drawable.ic_model_brand_doubao,
    "fireworks" to R.drawable.ic_model_brand_fireworks,
    "gemini" to R.drawable.ic_model_brand_gemini,
    "geminicli" to R.drawable.ic_model_brand_geminicli,
    "github" to R.drawable.ic_model_brand_github,
    "githubcopilot" to R.drawable.ic_model_brand_githubcopilot,
    "google" to R.drawable.ic_model_brand_google,
    "grok" to R.drawable.ic_model_brand_grok,
    "groq" to R.drawable.ic_model_brand_groq,
    "huggingface" to R.drawable.ic_model_brand_huggingface,
    "hunyuan" to R.drawable.ic_model_brand_hunyuan,
    "kimi" to R.drawable.ic_model_brand_kimi,
    "llamacpp" to R.drawable.ic_model_brand_llamacpp,
    "lmstudio" to R.drawable.ic_model_brand_lmstudio,
    "minimax" to R.drawable.ic_model_brand_minimax,
    "mistral" to R.drawable.ic_model_brand_mistral,
    "modelscope" to R.drawable.ic_model_brand_modelscope,
    "moonshot" to R.drawable.ic_model_brand_moonshot,
    "newapi" to R.drawable.ic_model_brand_newapi,
    "nvidia" to R.drawable.ic_model_brand_nvidia,
    "ollama" to R.drawable.ic_model_brand_ollama,
    "openai" to R.drawable.ic_model_brand_openai,
    "openrouter" to R.drawable.ic_model_brand_openrouter,
    "perplexity" to R.drawable.ic_model_brand_perplexity,
    "qwen" to R.drawable.ic_model_brand_qwen,
    "replicate" to R.drawable.ic_model_brand_replicate,
    "siliconflow" to R.drawable.ic_model_brand_siliconflow,
    "stepfun" to R.drawable.ic_model_brand_stepfun,
    "together" to R.drawable.ic_model_brand_together,
    "vertexai" to R.drawable.ic_model_brand_vertexai,
    "vllm" to R.drawable.ic_model_brand_vllm,
    "volcengine" to R.drawable.ic_model_brand_volcengine,
    "wenxin" to R.drawable.ic_model_brand_wenxin,
    "xai" to R.drawable.ic_model_brand_xai,
    "yi" to R.drawable.ic_model_brand_yi,
    "zhipu" to R.drawable.ic_model_brand_zhipu
)

private val MONOCHROME_BRAND_KEYS = setOf(
    "openrouter",
    "openai",
    "anthropic",
    "githubcopilot",
    "github",
    "cursor",
    "grok",
    "xai",
    "moonshot",
    "kimi",
    "stepfun",
    "yi",
    "groq",
    "cerebras",
    "ollama",
    "lmstudio",
    "llamacpp",
    "replicate"
)

internal fun resolveOfficialBrandAsset(brandKey: String): OfficialBrandAsset? {
    val raw = brandKey.trim().lowercase().replace('_', '-').replace(' ', '-')
    val canonical = when (raw) {
        "agy-remote", "antigravity-remote", "antigravity" -> "antigravity"
        "codex", "openai-codex" -> "openai"
        "anthropic-claude" -> "claude"
        "google-gemini" -> "gemini"
        "gemini-cli" -> "geminicli"
        "github-copilot" -> "githubcopilot"
        "qwen-portal" -> "qwen"
        "llama-cpp" -> "llamacpp"
        "lm-studio" -> "lmstudio"
        "vertex-ai" -> "vertexai"
        "baidu-cloud" -> "baiducloud"
        "new-api" -> "newapi"
        "302-ai", "302ai" -> "ai302"
        "hugging-face" -> "huggingface"
        else -> raw
    }
    val resId = ALL_OFFICIAL_BRAND_RES_IDS[canonical] ?: return null
    return OfficialBrandAsset(
        resId = resId,
        isMonochrome = canonical in MONOCHROME_BRAND_KEYS
    )
}

/**
 * Renders official vendor vector icons (synced from Web/Host @lobehub/icons).
 * When [framed] is true, wraps the icon in a crisp neutral squircle badge that
 * preserves full-color and monochrome vendor marks faithfully in both light and dark modes.
 */
@Composable
fun ModelBrandIcon(
    brandKey: String,
    fallbackLabel: String = "",
    size: Dp = 28.dp,
    framed: Boolean = true,
    isProviderFallback: Boolean = false,
    tintOverride: Color? = null,
    modifier: Modifier = Modifier
) {
    val colors = RokBotPalette
    val asset = resolveOfficialBrandAsset(brandKey)
    val iconTint = when {
        asset != null && asset.isMonochrome -> tintOverride ?: colors.textPrimary
        asset != null -> Color.Unspecified
        else -> tintOverride ?: colors.textSecondary
    }

    if (!framed) {
        if (asset != null) {
            Icon(
                painter = painterResource(id = asset.resId),
                contentDescription = null,
                tint = iconTint,
                modifier = modifier.size(size)
            )
        } else if (isProviderFallback) {
            Icon(
                imageVector = Icons.Rounded.Hub,
                contentDescription = null,
                tint = tintOverride ?: colors.textSecondary,
                modifier = modifier.size(size)
            )
        } else {
            val ch = (fallbackLabel.ifBlank { brandKey }.trim().firstOrNull() ?: 'M').uppercaseChar()
            Box(
                modifier = modifier
                    .size(size)
                    .clip(RoundedCornerShape(size * 0.28f))
                    .background(colors.bgSurface2),
                contentAlignment = Alignment.Center
            ) {
                Text(
                    text = ch.toString(),
                    color = tintOverride ?: colors.textSecondary,
                    fontSize = (size.value * 0.56f).sp,
                    fontWeight = FontWeight.Bold
                )
            }
        }
        return
    }

    val cornerRadius = size * 0.27f
    if (asset != null) {
        val tileBg = if (colors.isDark) Color(0xFF252529) else Color.White
        val borderColor = if (colors.isDark) {
            Color.White.copy(alpha = 0.11f)
        } else {
            Color.Black.copy(alpha = 0.08f)
        }
        Surface(
            shape = RoundedCornerShape(cornerRadius),
            color = tileBg,
            border = BorderStroke(0.75.dp, borderColor),
            modifier = modifier.size(size)
        ) {
            Box(modifier = Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                Icon(
                    painter = painterResource(id = asset.resId),
                    contentDescription = null,
                    tint = iconTint,
                    modifier = Modifier.size(size * 0.62f)
                )
            }
        }
    } else {
        Surface(
            shape = RoundedCornerShape(cornerRadius),
            color = colors.bgSurface2,
            border = BorderStroke(0.75.dp, colors.border.copy(alpha = 0.7f)),
            modifier = modifier.size(size)
        ) {
            Box(modifier = Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                if (isProviderFallback) {
                    Icon(
                        imageVector = Icons.Rounded.Hub,
                        contentDescription = null,
                        tint = tintOverride ?: colors.textSecondary,
                        modifier = Modifier.size(size * 0.54f)
                    )
                } else {
                    val ch = (fallbackLabel.ifBlank { brandKey }.trim().firstOrNull() ?: 'M').uppercaseChar()
                    Text(
                        text = ch.toString(),
                        color = tintOverride ?: colors.textSecondary,
                        fontSize = (size.value * 0.44f).sp,
                        fontWeight = FontWeight.Bold
                    )
                }
            }
        }
    }
}
