package dev.rokbot.app.ui.components

import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.app.ui.theme.tr
import dev.rokbot.design.tokens.RokBotRadius
import dev.rokbot.design.tokens.RokBotSize

private data class OnboardingStep(
    val icon: ImageVector,
    val badgeZh: String,
    val badgeEn: String,
    val titleZh: String,
    val titleEn: String,
    val bodyZh: String,
    val bodyEn: String,
    val tipZh: String,
    val tipEn: String
)

private val ONBOARDING_STEPS = listOf(
    OnboardingStep(
        icon = Icons.Rounded.SmartToy,
        badgeZh = "第 1 步 · 多 Bot 工作区",
        badgeEn = "Step 1 · Multi-Bot Workspace",
        titleZh = "打造你的专属 AI 团队",
        titleEn = "Your Personal AI Crew",
        bodyZh = "创建不同角色与指令的 Bot、组建群聊协作，并用自定义分组整理日常对话与例行任务。",
        bodyEn = "Create specialized Bots, collaborate in group chats, and organize threads with custom sidebar sections.",
        tipZh = "提示：点击首页右上角 + 可快速新建 Bot、群聊或分组。",
        tipEn = "Tip: Tap + in the top-right to create a Bot, group, or section."
    ),
    OnboardingStep(
        icon = Icons.Rounded.AutoAwesome,
        badgeZh = "第 2 步 · 模型路由与档案",
        badgeEn = "Step 2 · Model Routing",
        titleZh = "灵活切换主机模型档案",
        titleEn = "Switch Host Model Profiles",
        bodyZh = "前往 设置 → 模型，查看主机已配置的模型档案并一键切换默认对话路由；密钥与 Provider 配置统一在 Host 管理后台管理。",
        bodyEn = "Open Settings → Model to inspect Host-configured model profiles and switch your default route; provider keys live in Host Admin.",
        tipZh = "提示：管理员也可在 设置 → 模型 → 高级路由 中调整默认路由。",
        tipEn = "Tip: Admins can also adjust default routing in Settings → Model → Routing."
    ),
    OnboardingStep(
        icon = Icons.Rounded.Extension,
        badgeZh = "第 3 步 · 插件市场与连接器",
        badgeEn = "Step 3 · Plugins & Connectors",
        titleZh = "统一插件平台与 UI 扩展",
        titleEn = "Unified Plugins & Extensions",
        bodyZh = "在「连接应用」管理 MCP、OAuth 与桌面 CUA；在「插件市场」安装主题引擎、提示词工坊、数据看板或导入自定义插件清单。",
        bodyEn = "Manage MCP, OAuth & Desktop CUA in Connect Apps, and install UI themes, slash commands & widgets in Plugin Marketplace.",
        tipZh = "提示：启用插件后，首页、聊天栏与 Bot 详情将实时渲染扩展组件。",
        tipEn = "Tip: Enabled plugins render live widgets across Home, Chat & Bot Detail."
    ),
    OnboardingStep(
        icon = Icons.Rounded.Hub,
        badgeZh = "第 4 步 · 设置与例行任务",
        badgeEn = "Step 4 · Settings & Routines",
        titleZh = "快捷设置与 Webhook 触发",
        titleEn = "Quick Settings & Webhook Routines",
        bodyZh = "点击首页左上角头像直达设置（长按可快速切换账号）；在 Bot 详情 → 例行任务 中配置定时计划或 Webhook 触发器。",
        bodyEn = "Tap the top-left avatar on Home to open Settings (long-press to switch accounts), and configure scheduled or Webhook routines inside Bot Detail → Routines.",
        tipZh = "可随时在 设置 → 关于 中重新播放此引导。",
        tipEn = "You can replay this guide anytime from Settings → About."
    )
)

@Composable
fun OnboardingOverlay(
    onDismiss: () -> Unit
) {
    val colors = RokBotPalette
    val haptics = rememberRokBotHaptics()
    var stepIndex by remember { mutableIntStateOf(0) }
    val step = ONBOARDING_STEPS[stepIndex]
    val isFirst = stepIndex == 0
    val isLast = stepIndex == ONBOARDING_STEPS.lastIndex

    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(
            dismissOnBackPress = true,
            dismissOnClickOutside = false,
            usePlatformDefaultWidth = false
        )
    ) {
        Box(
            modifier = Modifier
                .fillMaxSize()
                .padding(horizontal = 20.dp, vertical = 24.dp),
            contentAlignment = Alignment.Center
        ) {
            Surface(
                shape = RoundedCornerShape(28.dp),
                color = colors.bgCard,
                border = BorderStroke(RokBotSize.border, colors.border),
                shadowElevation = 12.dp,
                modifier = Modifier
                    .fillMaxWidth()
                    .widthIn(max = 420.dp)
            ) {
                Column(
                    modifier = Modifier.padding(22.dp),
                    horizontalAlignment = Alignment.CenterHorizontally
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                            ONBOARDING_STEPS.indices.forEach { idx ->
                                val active = idx == stepIndex
                                Box(
                                    modifier = Modifier
                                        .height(6.dp)
                                        .width(if (active) 22.dp else 6.dp)
                                        .clip(CircleShape)
                                        .background(
                                            if (active) colors.blueAccent else colors.border
                                        )
                                )
                            }
                        }
                        Spacer(Modifier.weight(1f))
                        TextButton(
                            onClick = {
                                haptics.tick()
                                onDismiss()
                            },
                            contentPadding = PaddingValues(horizontal = 10.dp, vertical = 4.dp)
                        ) {
                            Text(
                                text = tr("跳过", "Skip"),
                                color = colors.textSecondary,
                                fontSize = 13.sp,
                                fontWeight = FontWeight.Medium
                            )
                        }
                    }

                    Spacer(Modifier.height(10.dp))

                    AnimatedContent(
                        targetState = stepIndex,
                        transitionSpec = {
                            val dir = if (targetState >= initialState) 1 else -1
                            (slideInHorizontally { dir * it / 4 } + fadeIn()) togetherWith
                                (slideOutHorizontally { -dir * it / 4 } + fadeOut())
                        },
                        label = "onboarding_step"
                    ) { idx ->
                        val cur = ONBOARDING_STEPS[idx]
                        Column(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalAlignment = Alignment.CenterHorizontally
                        ) {
                            Surface(
                                shape = RoundedCornerShape(22.dp),
                                color = colors.blueAccent.copy(alpha = 0.12f),
                                border = BorderStroke(RokBotSize.border, colors.blueAccent.copy(alpha = 0.28f)),
                                modifier = Modifier.size(72.dp)
                            ) {
                                Box(contentAlignment = Alignment.Center) {
                                    Icon(
                                        imageVector = cur.icon,
                                        contentDescription = null,
                                        tint = colors.blueAccent,
                                        modifier = Modifier.size(34.dp)
                                    )
                                }
                            }

                            Spacer(Modifier.height(16.dp))

                            Surface(
                                shape = RoundedCornerShape(RokBotRadius.pill),
                                color = colors.bgSurface2
                            ) {
                                Text(
                                    text = tr(cur.badgeZh, cur.badgeEn),
                                    color = colors.blueAccent,
                                    fontSize = 11.5.sp,
                                    fontWeight = FontWeight.SemiBold,
                                    modifier = Modifier.padding(horizontal = 10.dp, vertical = 4.dp)
                                )
                            }

                            Spacer(Modifier.height(12.dp))

                            Text(
                                text = tr(cur.titleZh, cur.titleEn),
                                color = colors.textPrimary,
                                fontSize = 21.sp,
                                fontWeight = FontWeight.Bold,
                                textAlign = TextAlign.Center
                            )

                            Spacer(Modifier.height(10.dp))

                            Text(
                                text = tr(cur.bodyZh, cur.bodyEn),
                                color = colors.textSecondary,
                                fontSize = 14.sp,
                                lineHeight = 20.sp,
                                textAlign = TextAlign.Center
                            )

                            Spacer(Modifier.height(14.dp))

                            Surface(
                                shape = RoundedCornerShape(14.dp),
                                color = colors.bgSurface2,
                                border = BorderStroke(RokBotSize.border, colors.border),
                                modifier = Modifier.fillMaxWidth()
                            ) {
                                Row(
                                    modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
                                    verticalAlignment = Alignment.CenterVertically
                                ) {
                                    Icon(
                                        imageVector = Icons.Rounded.Lightbulb,
                                        contentDescription = null,
                                        tint = colors.warning,
                                        modifier = Modifier.size(16.dp)
                                    )
                                    Spacer(Modifier.width(8.dp))
                                    Text(
                                        text = tr(cur.tipZh, cur.tipEn),
                                        color = colors.textSecondary,
                                        fontSize = 12.sp,
                                        lineHeight = 16.sp
                                    )
                                }
                            }
                        }
                    }

                    Spacer(Modifier.height(20.dp))

                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(10.dp)
                    ) {
                        if (!isFirst) {
                            OutlinedButton(
                                onClick = {
                                    haptics.tick()
                                    stepIndex = (stepIndex - 1).coerceAtLeast(0)
                                },
                                shape = RoundedCornerShape(RokBotRadius.pill),
                                border = BorderStroke(RokBotSize.border, colors.border),
                                modifier = Modifier
                                    .weight(1f)
                                    .height(46.dp)
                            ) {
                                Text(tr("上一步", "Back"), color = colors.textPrimary)
                            }
                        }
                        Button(
                            onClick = {
                                if (isLast) {
                                    haptics.confirm()
                                    onDismiss()
                                } else {
                                    haptics.tick()
                                    stepIndex = (stepIndex + 1).coerceAtMost(ONBOARDING_STEPS.lastIndex)
                                }
                            },
                            shape = RoundedCornerShape(RokBotRadius.pill),
                            colors = ButtonDefaults.buttonColors(
                                containerColor = colors.accent,
                                contentColor = colors.accentText
                            ),
                            modifier = Modifier
                                .weight(if (isFirst) 1f else 1.4f)
                                .height(46.dp)
                        ) {
                            Text(
                                text = if (isLast) tr("开始使用", "Get Started") else tr("下一步", "Next"),
                                fontWeight = FontWeight.Bold,
                                fontSize = 15.sp
                            )
                        }
                    }
                }
            }
        }
    }
}
