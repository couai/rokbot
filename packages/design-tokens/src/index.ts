import tokensData from '../tokens.json' with { type: 'json' };

export type ThemeMode = 'light' | 'dark';

export interface RokBotColorPalette {
  bgPaper: string;
  bgCard: string;
  bgSurface2: string;
  bgHeader: string;
  textPrimary: string;
  textSecondary: string;
  textMuted: string;
  border: string;
  accent: string;
  accentText: string;
  blueAccent: string;
  userBubble: string;
  userBubbleText: string;
  assistantBubble: string;
  assistantBubbleText: string;
  toolBubble: string;
  danger: string;
  success: string;
  warning: string;
  /** text-primary at 12% alpha, #RRGGBBAA */
  ripple: string;
  /** text-primary at 16% alpha, #RRGGBBAA */
  pressOverlay: string;
  bgSidebar: string;
  bgGlass: string;
  borderSubtle: string;
  bgCodeBlock: string;
  bgCodeHeader: string;
  codeCommand: string;
  pendingAccent: string;
  tableHeaderBg: string;
  shadowAmbient: string;
  switchTrackOn: string;
  switchThumbOn: string;
  switchTrackOff: string;
  switchThumbOff: string;
  surfaceSidebar: string;
  surfaceChrome: string;
  surfacePane: string;
  surfaceElevated: string;
  hairlineRing: string;
  hairlineStrong: string;
  specularSheen: string;
  specularRim: string;
  bgCardOpaque: string;
  linkText: string;
  liftDim: string;
  semanticRed: string;
  semanticGreen: string;
  semanticBlue: string;
  semanticAmber: string;
  semanticPurple: string;
}

export type BotAvatarStyleId = 'orb' | 'chassis' | 'antenna' | 'visor' | 'pixel' | 'official';

export interface BotAvatarStyle {
  id: BotAvatarStyleId;
  nameZh: string;
  nameEn: string;
  subtitleZh: string;
  subtitleEn: string;
  accent: string;
  default: boolean;
}

export type LogoAnimationState = 'idle' | 'connecting' | 'thinking' | 'success' | 'error';

export interface LogoAnimationSpec {
  cycleMs: number;
  curve: string;
}

export interface TypeStyle {
  size: number;
  weight: number;
}

export interface SoundAssetDescriptor {
  id: string;
  file: string;
  durationMs: number;
}

export interface RokBotDesignTokens {
  version: string;
  source: string;
  colors: Record<ThemeMode, RokBotColorPalette>;
  avatarPalette: readonly string[];
  botAvatarStyles: readonly BotAvatarStyle[];
  logoAnimation: Record<LogoAnimationState, LogoAnimationSpec>;
  brand: {
    tileGradientStart: string;
    tileGradientEnd: string;
    androidIconBackground: string;
    tileGradientAngleDeg: number;
  };
  radius: {
    card: number;
    input: number;
    pill: number;
    bubble: number;
    sheet: number;
    xs: number;
    sm: number;
    md: number;
    lg: number;
    xl: number;
    xxl: number;
  };
  size: {
    circleButton: number;
    rowMin: number;
    listAvatar: number;
    detailAvatar: number;
    statusDot: number;
    statusDotRing: number;
    chevronBox: number;
    chevronStroke: number;
    minTouchTarget: number;
    border: number;
    divider: number;
  };
  pad: {
    cardHorizontal: number;
    cardVertical: number;
    rowLeft: number;
    rowTop: number;
    rowRight: number;
    rowBottom: number;
    dividerInset: number;
    headerHorizontal: number;
    headerVertical: number;
    sectionLabelTop: number;
    sectionLabelBottom: number;
  };
  type: {
    navRow: TypeStyle;
    input: TypeStyle;
    sectionLabel: TypeStyle;
    listTitle: TypeStyle;
    listPreview: TypeStyle;
    timestamp: TypeStyle;
    headerTitle: TypeStyle;
    pillButton: TypeStyle;
  };
  motion: {
    durFast: number;
    durBase: number;
    durSheet: number;
    suggestionBarFade: number;
    chipFadeIn: number;
    chipStagger: number;
    shimmerPeriod: number;
    busySpin: number;
  };
  sounds: readonly SoundAssetDescriptor[];
}

export const tokens: RokBotDesignTokens = tokensData as RokBotDesignTokens;

export const BOT_AVATAR_STYLES: readonly BotAvatarStyle[] = tokens.botAvatarStyles;
export const DEFAULT_BOT_AVATAR_STYLE: BotAvatarStyleId =
  tokens.botAvatarStyles.find((style) => style.default)?.id ?? 'orb';
export const LOGO_ANIMATION: Record<LogoAnimationState, LogoAnimationSpec> = tokens.logoAnimation;

export function getBotAvatarStyle(id?: string | null): BotAvatarStyle {
  return (
    BOT_AVATAR_STYLES.find((style) => style.id === id) ??
    BOT_AVATAR_STYLES.find((style) => style.default) ??
    BOT_AVATAR_STYLES[0]!
  );
}

export function getPalette(mode: ThemeMode): RokBotColorPalette {
  return tokens.colors[mode];
}

/** Stable fallback-avatar colour for an agent id (UX_SPEC §1.1). */
export function avatarColorFor(agentId: string): string {
  const key = agentId.trim() || 'G';
  let hash = 0;
  for (let i = 0; i < key.length; i += 1) {
    hash = (Math.imul(31, hash) + key.charCodeAt(i)) | 0;
  }
  return tokens.avatarPalette[Math.abs(hash) % tokens.avatarPalette.length] ?? '#2563EB';
}

/** Fallback avatar glyph: first character for CJK names, else initials of the first two words. */
export function avatarInitials(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return 'B';
  const first = trimmed.codePointAt(0) ?? 0;
  if (first > 127) return String.fromCodePoint(first);
  const words = trimmed.split(/\s+/).filter(Boolean);
  if (words.length >= 2) return `${words[0]![0]}${words[1]![0]}`.toUpperCase();
  return trimmed[0]!.toUpperCase();
}
