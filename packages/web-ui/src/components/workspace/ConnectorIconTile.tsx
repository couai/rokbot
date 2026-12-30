import React from 'react';

export interface ConnectorIconTileProps {
  id: string;
  name?: string;
  category?: string;
  icon?: string;
  size?: 'sm' | 'md' | 'lg';
  className?: string;
}

const SIZE_CLASSES: Record<'sm' | 'md' | 'lg', { box: string; icon: number; text: string }> = {
  sm: { box: 'w-8 h-8 rounded-[9px]', icon: 18, text: 'text-[13px]' },
  md: { box: 'w-11 h-11 rounded-[12px]', icon: 24, text: 'text-[16px]' },
  lg: { box: 'w-14 h-14 rounded-[15px]', icon: 30, text: 'text-[20px]' },
};

export function resolveModelBrandKey(name = '', baseUrl = '', extra = ''): string {
  const nameExtra = `${name} ${extra}`.toLowerCase();
  const url = baseUrl.toLowerCase();
  const hay = `${nameExtra} ${url}`;
  if (hay.includes('copilot') || hay.includes('github')) return 'github-copilot';
  if (hay.includes('gemini') || hay.includes('google') || hay.includes('antigravity')) return 'google';
  if (hay.includes('anthropic') || hay.includes('claude')) return 'anthropic';
  if (hay.includes('deepseek')) return 'deepseek';
  if (hay.includes('qwen') || hay.includes('dashscope') || hay.includes('tongyi')) return 'qwen';
  if (hay.includes('xai') || hay.includes('grok')) return 'xai';
  if (hay.includes('openrouter')) return 'openrouter';
  if (hay.includes('groq')) return 'groq';
  if (hay.includes('ollama') || hay.includes('11434')) return 'ollama';
  if (hay.includes('moonshot') || hay.includes('kimi')) return 'moonshot';
  if (hay.includes('zhipu') || hay.includes('glm') || hay.includes('bigmodel')) return 'zhipu';
  if (hay.includes('minimax')) return 'minimax';
  if (hay.includes('silicon')) return 'siliconflow';
  if (hay.includes('lm studio') || hay.includes('1234')) return 'lmstudio';
  if (nameExtra.includes('openai') || url.includes('api.openai.com') || hay.includes('chatgpt') || hay.includes('codex') || hay.includes('gpt')) return 'openai';
  if (hay.includes('demo')) return 'demo';
  return 'custom-oauth';
}

function normId(id: string): string {
  return id.trim().toLowerCase().replace(/[_\s]+/g, '-');
}

function hashColorPair(seed: string): [string, string] {
  const palettes: Array<[string, string]> = [
    ['#3B82F6', '#1D4ED8'],
    ['#6366F1', '#4338CA'],
    ['#10B981', '#047857'],
    ['#F59E0B', '#D97706'],
    ['#EC4899', '#BE185D'],
    ['#06B6D4', '#0E7490'],
    ['#8B5CF6', '#6D28D9'],
  ];
  let h = 0;
  for (let i = 0; i < seed.length; i += 1) {
    h = (h * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return palettes[h % palettes.length]!;
}

/**
 * Upstream Sand-style squircle app tile with authentic full-color brand geometry
 * and hairline inset ring so Connectors & Plugins read icon-first at a glance.
 */
export const ConnectorIconTile: React.FC<ConnectorIconTileProps> = ({
  id,
  name = '',
  icon: iconName,
  size = 'md',
  className = '',
}) => {
  const key = normId(id);
  const { box, icon, text } = SIZE_CLASSES[size];
  const uid = React.useId().replace(/:/g, '');

  let bg = '#FFFFFF';
  let isDarkTile = false;
  let glyph: React.ReactNode = null;

  switch (key) {
    case 'cua-driver':
    case 'cua':
    case 'desktop-cua': {
      bg = 'linear-gradient(155deg, #2B7BFF 0%, #4F46E5 100%)';
      isDarkTile = true;
      glyph = (
        <svg width={icon} height={icon} viewBox="0 0 24 24" fill="none">
          <rect x="2.5" y="4" width="19" height="13" rx="2.6" fill="rgba(255,255,255,0.22)" stroke="#FFFFFF" strokeWidth="1.7" />
          <path d="M8.5 20h7M12 17v3" stroke="#FFFFFF" strokeWidth="1.7" strokeLinecap="round" />
          <path d="M10.5 8.5l4.8 3.2-2 .7-.8 2-2-5.9z" fill="#FFFFFF" />
        </svg>
      );
      break;
    }

    case 'gitea':
    case 'forgejo': {
      bg = '#609926';
      isDarkTile = true;
      glyph = (
        <svg width={icon} height={icon} viewBox="0 0 24 24" fill="none" stroke="#FFFFFF" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
          <path d="M7 9h8v5a4 4 0 01-4 4 4 4 0 01-4-4V9z" />
          <path d="M15 10h2a2 2 0 010 4h-2" />
          <path d="M10 6l1-2M13 6l1-2" />
        </svg>
      );
      break;
    }

    case 'gmail': {
      bg = '#FFFFFF';
      glyph = (
        <svg width={icon} height={icon} viewBox="0 0 24 24" fill="none">
          <path d="M3 7.2v9.8c0 .83.67 1.5 1.5 1.5H7V11.2L3 8.2v-1z" fill="#4285F4" />
          <path d="M21 7.2v9.8c0 .83-.67 1.5-1.5 1.5H17V11.2l4-3v-1z" fill="#34A853" />
          <path d="M17 11.2V6.3L12 10 7 6.3v4.9l5 3.7 5-3.7z" fill="#EA4335" />
          <path d="M3 7.2c0-.95 1.07-1.5 1.85-.92L7 7.9v3.3L3 8.2v-1z" fill="#C5221F" />
          <path d="M21 7.2c0-.95-1.07-1.5-1.85-.92L17 7.9v3.3l4-3v-1z" fill="#FBBC04" />
        </svg>
      );
      break;
    }

    case 'google-calendar':
    case 'calendar': {
      bg = '#FFFFFF';
      glyph = (
        <svg width={icon} height={icon} viewBox="0 0 24 24" fill="none">
          <path d="M6.5 3.5h11v4h-11z" fill="#4285F4" />
          <path d="M17.5 3.5h2A1.5 1.5 0 0 1 21 5v2.5h-3.5v-4z" fill="#1967D2" />
          <path d="M3 7.5h3.5v10H3z" fill="#4285F4" />
          <path d="M17.5 7.5H21v10h-3.5z" fill="#34A853" />
          <path d="M6.5 17.5h11V21h-11z" fill="#FBBC04" />
          <path d="M17.5 17.5H21L17.5 21v-3.5z" fill="#EA4335" />
          <path d="M3 5a1.5 1.5 0 0 1 1.5-1.5h2v4H3V5z" fill="#669DF6" />
          <path d="M3 17.5h3.5V21h-2A1.5 1.5 0 0 1 3 19.5v-2z" fill="#1967D2" />
          <rect x="6.5" y="7.5" width="11" height="10" fill="#FFFFFF" />
          <text x="12" y="15.3" textAnchor="middle" fontSize="8" fontWeight="700" fill="#1A73E8" fontFamily="system-ui, sans-serif">31</text>
        </svg>
      );
      break;
    }

    case 'google-drive':
    case 'gdrive': {
      bg = '#FFFFFF';
      glyph = (
        <svg width={icon} height={icon} viewBox="0 0 24 24" fill="none">
          <path d="M8.8 4h6.4l5.6 9.7h-6.4L8.8 4z" fill="#FBBC04" />
          <path d="M8.8 4L2.8 14.3l3.2 5.5 6-10.3L8.8 4z" fill="#34A853" />
          <path d="M6 19.8h12.2l2.6-4.5H8.6L6 19.8z" fill="#4285F4" />
        </svg>
      );
      break;
    }

    case 'google-docs':
    case 'gdocs': {
      bg = '#3B82F6';
      isDarkTile = true;
      glyph = (
        <svg width={icon} height={icon} viewBox="0 0 24 24" fill="none">
          <path d="M6 3.5h8l4 4v13a1.5 1.5 0 0 1-1.5 1.5h-10A1.5 1.5 0 0 1 5 20.5V5A1.5 1.5 0 0 1 6.5 3.5z" fill="#FFFFFF" />
          <path d="M14 3.5l4 4h-3a1 1 0 0 1-1-1V3.5z" fill="#BFDBFE" />
          <path d="M8 11h8M8 14h8M8 17h5" stroke="#2563EB" strokeWidth="1.6" strokeLinecap="round" />
        </svg>
      );
      break;
    }

    case 'google-sheets':
    case 'gsheets': {
      bg = '#0F9D58';
      isDarkTile = true;
      glyph = (
        <svg width={icon} height={icon} viewBox="0 0 24 24" fill="none">
          <rect x="4.5" y="3.5" width="15" height="17" rx="2" fill="#FFFFFF" />
          <rect x="7" y="8" width="10" height="8.5" rx="0.8" stroke="#0F9D58" strokeWidth="1.4" />
          <path d="M7 12.2h10M11.8 8v8.5" stroke="#0F9D58" strokeWidth="1.4" />
        </svg>
      );
      break;
    }

    case 'outlook-mail':
    case 'outlook': {
      bg = '#0078D4';
      isDarkTile = true;
      glyph = (
        <svg width={icon} height={icon} viewBox="0 0 24 24" fill="none">
          <rect x="3" y="6" width="18" height="12" rx="2" fill="#FFFFFF" fillOpacity="0.96" />
          <path d="M3.8 7.2L12 13l8.2-5.8" stroke="#0078D4" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      );
      break;
    }

    case 'notion': {
      bg = '#FFFFFF';
      glyph = (
        <svg width={icon} height={icon} viewBox="0 0 24 24" fill="none">
          <path d="M4.6 5.2L16 4l4 2.4v12.4l-11.2.8-4.2-2.6V5.2z" fill="#FFFFFF" stroke="#18181B" strokeWidth="1.65" strokeLinejoin="round" />
          <path d="M9.2 15.5V9.1l1.7-.1 3.7 4.7V8.8l1.6-.1v6.5l-1.6.1-3.8-4.8v4.9l-1.6.1z" fill="#18181B" />
        </svg>
      );
      break;
    }

    case 'slack': {
      bg = '#FFFFFF';
      glyph = (
        <svg width={icon} height={icon} viewBox="0 0 24 24" fill="none">
          <rect x="9.6" y="3" width="2.5" height="6.8" rx="1.25" fill="#36C5F0" />
          <rect x="3" y="9.6" width="6.8" height="2.5" rx="1.25" fill="#36C5F0" />
          <rect x="14.2" y="9.6" width="6.8" height="2.5" rx="1.25" fill="#2EB67D" />
          <rect x="14.2" y="3" width="2.5" height="6.8" rx="1.25" fill="#2EB67D" />
          <rect x="11.9" y="14.2" width="2.5" height="6.8" rx="1.25" fill="#ECB22E" />
          <rect x="14.2" y="14.2" width="6.8" height="2.5" rx="1.25" fill="#ECB22E" />
          <rect x="3" y="11.9" width="6.8" height="2.5" rx="1.25" fill="#E01E5A" />
          <rect x="7.3" y="14.2" width="2.5" height="6.8" rx="1.25" fill="#E01E5A" />
        </svg>
      );
      break;
    }

    case 'discord': {
      bg = '#5865F2';
      isDarkTile = true;
      glyph = (
        <svg width={icon} height={icon} viewBox="0 0 24 24" fill="none">
          <path d="M18.6 6.4A13.5 13.5 0 0 0 15.2 5l-.2.4c1.2.35 2.1.9 2.7 1.4a11 11 0 0 0-5.7-1.1 11 11 0 0 0-5.7 1.1c.6-.5 1.5-1.05 2.7-1.4L8.8 5a13.5 13.5 0 0 0-3.4 1.4C3.6 9.5 3.1 12.6 3.3 15.7c1.4 1.1 2.9 1.7 4.4 2.1l.9-1.4c-.6-.2-1.1-.5-1.6-.9.5.35 2.4 1.25 5 1.25s4.5-.9 5-1.25c-.5.4-1 .7-1.6.9l.9 1.4c1.5-.4 3-1 4.4-2.1.3-3.5-.5-6.6-2.1-9.3zM9.2 13.9c-.8 0-1.45-.73-1.45-1.63s.64-1.63 1.45-1.63 1.46.74 1.45 1.63c0 .9-.64 1.63-1.45 1.63zm5.6 0c-.8 0-1.45-.73-1.45-1.63s.64-1.63 1.45-1.63 1.46.74 1.45 1.63c0 .9-.64 1.63-1.45 1.63z" fill="#FFFFFF" />
        </svg>
      );
      break;
    }

    case 'telegram': {
      bg = 'linear-gradient(180deg, #37AEE2 0%, #1E96C8 100%)';
      isDarkTile = true;
      glyph = (
        <svg width={icon} height={icon} viewBox="0 0 24 24" fill="none">
          <path d="M19.8 5.2L3.8 11.4c-.8.3-.78 1.44.04 1.7l4.1 1.3 1.5 4.6c.22.68 1.07.88 1.58.36l2.3-2.3 4.3 3.16c.62.46 1.5.12 1.67-.64l2.3-13c.16-.87-.68-1.6-1.49-1.38z" fill="#FFFFFF" />
        </svg>
      );
      break;
    }

    case 'feishu':
    case 'lark': {
      bg = 'linear-gradient(145deg, #00D6B9 0%, #3370FF 100%)';
      isDarkTile = true;
      glyph = (
        <svg width={icon} height={icon} viewBox="0 0 24 24" fill="none">
          <path d="M4.5 7.5l6.8 3.2 8.2-4.2-4.5 7.5 3.5 3.5-8.2-1.5-4.8 3.2 2.4-6.4-3.4-5.3z" fill="#FFFFFF" />
        </svg>
      );
      break;
    }

    case 'github': {
      bg = '#181717';
      isDarkTile = true;
      glyph = (
        <svg width={icon} height={icon} viewBox="0 0 24 24" fill="none">
          <path
            fillRule="evenodd"
            clipRule="evenodd"
            d="M12 3C7.03 3 3 7.08 3 12.1c0 4.02 2.57 7.42 6.14 8.62.45.08.62-.2.62-.44 0-.22-.01-.94-.01-1.7-2.25.42-2.83-.55-3.01-1.06-.1-.26-.54-1.06-.92-1.27-.31-.17-.76-.6-.01-.61.71-.01 1.21.66 1.38.93.81 1.37 2.1.99 2.62.75.08-.59.31-.99.57-1.22-2-.23-4.09-1.01-4.09-4.49 0-.99.35-1.8.93-2.43-.09-.23-.41-1.16.09-2.41 0 0 .76-.24 2.48.93a8.5 8.5 0 0 1 4.5 0c1.72-1.17 2.48-.93 2.48-.93.5 1.25.18 2.18.09 2.41.58.63.93 1.44.93 2.43 0 3.49-2.1 4.26-4.1 4.49.32.28.61.82.61 1.66 0 1.2-.01 2.17-.01 2.47 0 .24.16.53.62.44A9.12 9.12 0 0 0 21 12.1C21 7.08 16.97 3 12 3z"
            fill="#FFFFFF"
          />
        </svg>
      );
      break;
    }

    case 'linear': {
      bg = '#5E6AD2';
      isDarkTile = true;
      glyph = (
        <svg width={icon} height={icon} viewBox="0 0 24 24" fill="none">
          <circle cx="12" cy="12" r="8.2" stroke="#FFFFFF" strokeWidth="1.8" />
          <path d="M5.4 13.8l4.8 4.8M4.6 10.7l8.7 8.7M6.8 7.9l9.3 9.3" stroke="#FFFFFF" strokeWidth="1.55" strokeLinecap="round" />
        </svg>
      );
      break;
    }

    case 'jira': {
      bg = '#0052CC';
      isDarkTile = true;
      glyph = (
        <svg width={icon} height={icon} viewBox="0 0 24 24" fill="none">
          <path d="M12.2 4.2L6 10.4l3.1 3.1 3.1-3.1 5.6 5.6 2.8-2.8-8.4-9z" fill="#FFFFFF" />
          <path d="M12.2 12.2L8.4 16l3.8 3.8L16 16l-3.8-3.8z" fill="#93C5FD" />
        </svg>
      );
      break;
    }

    case 'confluence': {
      bg = '#2684FF';
      isDarkTile = true;
      glyph = (
        <svg width={icon} height={icon} viewBox="0 0 24 24" fill="none">
          <path d="M4.5 14.5c2.2 2.8 5.2 4 8.7 2.5 2.4-1 4.2-.3 6.3 1.5" stroke="#FFFFFF" strokeWidth="2.3" strokeLinecap="round" />
          <path d="M19.5 9.5c-2.2-2.8-5.2-4-8.7-2.5-2.4 1-4.2.3-6.3-1.5" stroke="#DBEAFE" strokeWidth="2.3" strokeLinecap="round" />
        </svg>
      );
      break;
    }

    case 'vercel': {
      bg = '#141414';
      isDarkTile = true;
      glyph = (
        <svg width={icon} height={icon} viewBox="0 0 24 24" fill="none">
          <path d="M12 5L20 18.5H4L12 5z" fill="#FFFFFF" />
        </svg>
      );
      break;
    }

    case 'cloudflare': {
      bg = '#FFFFFF';
      glyph = (
        <svg width={icon} height={icon} viewBox="0 0 24 24" fill="none">
          <path d="M17.2 16.5H6.8a3.2 3.2 0 0 1-.4-6.38 4.6 4.6 0 0 1 8.85-.82A3.6 3.6 0 0 1 17.2 16.5z" fill="#F38020" />
          <path d="M18 16.5h1.5a2.1 2.1 0 0 0 .3-4.18 2.6 2.6 0 0 0-3.2-.8" fill="#FAAE40" />
        </svg>
      );
      break;
    }

    case 'supabase': {
      bg = '#18181B';
      isDarkTile = true;
      glyph = (
        <svg width={icon} height={icon} viewBox="0 0 24 24" fill="none">
          <path d="M13.2 20.2c-.5.63-1.52.28-1.52-.53v-6.1h6.35c1.15 0 1.79 1.33 1.07 2.23l-5.9 4.4z" fill="#3ECF8E" />
          <path d="M10.8 3.8c.5-.63 1.52-.28 1.52.53v6.1H5.97c-1.15 0-1.79-1.33-1.07-2.23l5.9-4.4z" fill="#6EE7B7" />
        </svg>
      );
      break;
    }

    case 'sentry': {
      bg = '#362D59';
      isDarkTile = true;
      glyph = (
        <svg width={icon} height={icon} viewBox="0 0 24 24" fill="none">
          <path d="M12 4.5l-7 12h3.2a8.2 8.2 0 0 1 4.1-4.9l1.4 2.4c-1.4.8-2.3 2.1-2.6 3.5H19L12 4.5z" fill="#FFFFFF" />
        </svg>
      );
      break;
    }

    case 'postgres':
    case 'postgresql': {
      bg = '#336791';
      isDarkTile = true;
      glyph = (
        <svg width={icon} height={icon} viewBox="0 0 24 24" fill="none">
          <ellipse cx="12" cy="7" rx="6.5" ry="2.6" stroke="#FFFFFF" strokeWidth="1.65" />
          <path d="M5.5 7v10c0 1.44 2.9 2.6 6.5 2.6s6.5-1.16 6.5-2.6V7" stroke="#FFFFFF" strokeWidth="1.65" />
          <path d="M5.5 12c0 1.44 2.9 2.6 6.5 2.6s6.5-1.16 6.5-2.6" stroke="#FFFFFF" strokeWidth="1.5" />
        </svg>
      );
      break;
    }

    case 'duckdb': {
      bg = '#18181B';
      isDarkTile = true;
      glyph = (
        <svg width={icon} height={icon} viewBox="0 0 24 24" fill="none">
          <circle cx="10.2" cy="12" r="5.2" fill="#FFF000" />
          <rect x="14.5" y="10.5" width="4.8" height="3" rx="1.5" fill="#FFF000" />
        </svg>
      );
      break;
    }

    case 'hubspot': {
      bg = '#FF7A59';
      isDarkTile = true;
      glyph = (
        <svg width={icon} height={icon} viewBox="0 0 24 24" fill="none">
          <circle cx="13" cy="12.5" r="3.4" stroke="#FFFFFF" strokeWidth="2" />
          <path d="M13 5.5v3.6M13 15.9v3M6.8 9l3.3 2M16 14.5l3 1.7" stroke="#FFFFFF" strokeWidth="1.8" strokeLinecap="round" />
          <circle cx="6.2" cy="8.7" r="1.4" fill="#FFFFFF" />
          <circle cx="13" cy="5.2" r="1.4" fill="#FFFFFF" />
        </svg>
      );
      break;
    }

    case 'salesforce': {
      bg = '#00A1E0';
      isDarkTile = true;
      glyph = (
        <svg width={icon} height={icon} viewBox="0 0 24 24" fill="none">
          <path d="M8 17h8.2a3.3 3.3 0 0 0 .4-6.58A4.4 4.4 0 0 0 8.5 8.8 3.6 3.6 0 0 0 4 12.3 3.7 3.7 0 0 0 8 17z" fill="#FFFFFF" />
        </svg>
      );
      break;
    }

    case 'stripe': {
      bg = '#635BFF';
      isDarkTile = true;
      glyph = (
        <svg width={icon} height={icon} viewBox="0 0 24 24" fill="none">
          <path d="M15.4 9.7c0-.9-.75-1.35-1.95-1.35-1.45 0-3.1.48-4.4 1.1V6.5c1.4-.58 2.95-.95 4.4-.95 2.95 0 4.85 1.48 4.85 4.05 0 3.95-5.65 3.35-5.65 5.1 0 .8.75 1.15 1.85 1.15 1.45 0 3.15-.52 4.4-1.2v3c-1.3.6-2.9.95-4.4.95-3.1 0-5.15-1.4-5.15-4.15 0-4.1 5.65-3.5 5.65-4.75z" fill="#FFFFFF" />
        </svg>
      );
      break;
    }

    case 'figma': {
      bg = '#1E1E1E';
      isDarkTile = true;
      glyph = (
        <svg width={icon} height={icon} viewBox="0 0 24 24" fill="none">
          <path d="M9.5 4h2.8v5H9.5a2.5 2.5 0 0 1 0-5z" fill="#F24E1E" />
          <path d="M12.3 4H15a2.5 2.5 0 0 1 0 5h-2.7V4z" fill="#FF7262" />
          <path d="M9.5 9h2.8v5H9.5a2.5 2.5 0 0 1 0-5z" fill="#A259FF" />
          <circle cx="14.8" cy="11.5" r="2.5" fill="#1ABCFE" />
          <path d="M9.5 14h2.8v2.5a2.5 2.5 0 1 1-2.8-2.5z" fill="#0ACF83" />
        </svg>
      );
      break;
    }

    case 'airtable': {
      bg = '#FFFFFF';
      glyph = (
        <svg width={icon} height={icon} viewBox="0 0 24 24" fill="none">
          <path d="M11.6 4.4L4.4 7.3c-.3.12-.3.56 0 .68l7.2 2.9c.3.12.64.12.94 0l7.2-2.9c.3-.12.3-.56 0-.68L12.54 4.4c-.3-.12-.64-.12-.94 0z" fill="#FCB400" />
          <path d="M12.8 12.1v7.2l7-2.8V9.3l-7 2.8z" fill="#18BFFF" />
          <path d="M11.2 12.1L4.2 9.3v7.2l7 2.8v-7.2z" fill="#F82B60" />
        </svg>
      );
      break;
    }

    case 'mcp-filesystem':
    case 'filesystem': {
      bg = 'linear-gradient(145deg, #3B82F6 0%, #2563EB 100%)';
      isDarkTile = true;
      glyph = (
        <svg width={icon} height={icon} viewBox="0 0 24 24" fill="none">
          <path d="M3.5 7.2A1.7 1.7 0 0 1 5.2 5.5h4l1.6 1.8h8a1.7 1.7 0 0 1 1.7 1.7v8.3a1.7 1.7 0 0 1-1.7 1.7H5.2a1.7 1.7 0 0 1-1.7-1.7V7.2z" fill="#FFFFFF" fillOpacity="0.94" />
        </svg>
      );
      break;
    }

    case 'mcp-git':
    case 'git': {
      bg = '#F05032';
      isDarkTile = true;
      glyph = (
        <svg width={icon} height={icon} viewBox="0 0 24 24" fill="none">
          <circle cx="7.5" cy="6.5" r="2" stroke="#FFFFFF" strokeWidth="1.8" />
          <circle cx="7.5" cy="17.5" r="2" stroke="#FFFFFF" strokeWidth="1.8" />
          <circle cx="16.5" cy="11.5" r="2" stroke="#FFFFFF" strokeWidth="1.8" />
          <path d="M7.5 8.5v7M9.2 7.5c3 0 5.3 1 6.3 2.5" stroke="#FFFFFF" strokeWidth="1.8" strokeLinecap="round" />
        </svg>
      );
      break;
    }

    case 'mcp-sqlite':
    case 'sqlite': {
      bg = '#0F80CC';
      isDarkTile = true;
      glyph = (
        <svg width={icon} height={icon} viewBox="0 0 24 24" fill="none">
          <ellipse cx="12" cy="7" rx="6" ry="2.4" stroke="#FFFFFF" strokeWidth="1.7" />
          <path d="M6 7v10c0 1.33 2.69 2.4 6 2.4s6-1.07 6-2.4V7" stroke="#FFFFFF" strokeWidth="1.7" />
          <path d="M6 12c0 1.33 2.69 2.4 6 2.4s6-1.07 6-2.4" stroke="#FFFFFF" strokeWidth="1.6" />
        </svg>
      );
      break;
    }

    case 'mcp-fetch':
    case 'fetch': {
      bg = 'linear-gradient(145deg, #10B981 0%, #059669 100%)';
      isDarkTile = true;
      glyph = (
        <svg width={icon} height={icon} viewBox="0 0 24 24" fill="none">
          <circle cx="12" cy="12" r="7.5" stroke="#FFFFFF" strokeWidth="1.7" />
          <ellipse cx="12" cy="12" rx="3.2" ry="7.5" stroke="#FFFFFF" strokeWidth="1.4" />
          <path d="M4.8 12h14.4" stroke="#FFFFFF" strokeWidth="1.4" />
        </svg>
      );
      break;
    }

    case 'openai':
    case 'openai-codex': {
      bg = '#10A37F';
      isDarkTile = true;
      glyph = (
        <svg width={icon} height={icon} viewBox="0 0 24 24" fill="none">
          <path
            d="M12 3.2c2.1 0 3.9 1.2 4.7 3 1.9.3 3.5 1.8 3.9 3.7.4 1.9-.4 3.9-2 5 .3 1.9-.7 3.8-2.4 4.7-1.7.9-3.8.6-5.2-.7-1.4 1.3-3.5 1.6-5.2.7-1.7-.9-2.7-2.8-2.4-4.7-1.6-1.1-2.4-3.1-2-5 .4-1.9 2-3.4 3.9-3.7.8-1.8 2.6-3 4.7-3z"
            stroke="#FFFFFF"
            strokeWidth="1.75"
            strokeLinejoin="round"
          />
          <circle cx="12" cy="12" r="2.6" stroke="#FFFFFF" strokeWidth="1.75" />
        </svg>
      );
      break;
    }

    case 'anthropic':
    case 'claude': {
      bg = '#D97757';
      isDarkTile = true;
      glyph = (
        <svg width={icon} height={icon} viewBox="0 0 24 24" fill="none">
          <path
            d="M14.2 5.2h2.4L21 18.8h-2.5l-1.1-3.3h-4.1l-1.1 3.3H9.7l4.5-13.6zm-.1 8.1h2.5l-1.2-3.9-1.3 3.9zM7.6 5.2H10L5.5 18.8H3L7.6 5.2z"
            fill="#FFFFFF"
          />
        </svg>
      );
      break;
    }

    case 'google':
    case 'gemini':
    case 'gemini-cli': {
      bg = '#FFFFFF';
      glyph = (
        <svg width={icon} height={icon} viewBox="0 0 24 24" fill="none">
          <defs>
            <linearGradient id="rokGemGrad" x1="0" y1="0" x2="24" y2="24" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#4285F4" />
              <stop offset="50%" stopColor="#8B5CF6" />
              <stop offset="100%" stopColor="#EC4899" />
            </linearGradient>
          </defs>
          <path
            d="M12 2.5C12.8 7.5 16.5 11.2 21.5 12C16.5 12.8 12.8 16.5 12 21.5C11.2 16.5 7.5 12.8 2.5 12C7.5 11.2 11.2 7.5 12 2.5Z"
            fill="url(#rokGemGrad)"
          />
        </svg>
      );
      break;
    }

    case 'github-copilot': {
      bg = '#18181B';
      isDarkTile = true;
      glyph = (
        <svg width={icon} height={icon} viewBox="0 0 24 24" fill="none">
          <path
            d="M12 3.5c4.5 0 8 2.8 8 6.8v4.2c0 2.3-1.8 4-4.2 4h-7.6C5.8 18.5 4 16.8 4 14.5v-4.2C4 6.3 7.5 3.5 12 3.5z"
            stroke="#FFFFFF"
            strokeWidth="1.75"
          />
          <rect x="7" y="9.5" width="4" height="3.2" rx="1.2" fill="#FFFFFF" />
          <rect x="13" y="9.5" width="4" height="3.2" rx="1.2" fill="#FFFFFF" />
        </svg>
      );
      break;
    }

    case 'qwen':
    case 'qwen-portal': {
      bg = '#615CED';
      isDarkTile = true;
      glyph = (
        <svg width={icon} height={icon} viewBox="0 0 24 24" fill="none">
          <polygon points="12,3 20,7.5 20,16.5 12,21 4,16.5 4,7.5" stroke="#FFFFFF" strokeWidth="1.8" strokeLinejoin="round" />
          <path d="M12 8.2L15.4 10.2V14L12 16L8.6 14V10.2Z" stroke="#FFFFFF" strokeWidth="1.6" strokeLinejoin="round" />
        </svg>
      );
      break;
    }

    case 'deepseek': {
      bg = '#4D6BFE';
      isDarkTile = true;
      glyph = (
        <svg width={icon} height={icon} viewBox="0 0 24 24" fill="none">
          <path
            d="M19.2 10.4c-.7-3.1-3.4-5.2-6.7-5.2-3.8 0-6.9 3-6.9 6.8 0 3.8 3.1 6.8 7 6.8 2.8 0 5.1-1.5 6.2-3.9.2-.4-.1-.8-.5-.7-1.1.3-2.2.1-3.1-.6 1.5-.2 2.9-1.2 4-3.2z"
            fill="#FFFFFF"
          />
          <circle cx="10.5" cy="12" r="1.15" fill="#4D6BFE" />
        </svg>
      );
      break;
    }

    case 'xai':
    case 'grok': {
      bg = '#09090B';
      isDarkTile = true;
      glyph = (
        <svg width={icon} height={icon} viewBox="0 0 24 24" fill="none">
          <circle cx="12" cy="12" r="7.5" stroke="rgba(255,255,255,0.45)" strokeWidth="1.5" />
          <path d="M6.5 17.5L17.5 6.5M7 7.5l9.5 9.5" stroke="#FFFFFF" strokeWidth="2.1" strokeLinecap="round" />
        </svg>
      );
      break;
    }

    case 'openrouter': {
      bg = '#6366F1';
      isDarkTile = true;
      glyph = (
        <svg width={icon} height={icon} viewBox="0 0 24 24" fill="none">
          <circle cx="6" cy="12" r="2.2" stroke="#FFFFFF" strokeWidth="1.8" />
          <circle cx="18" cy="7" r="2.2" stroke="#FFFFFF" strokeWidth="1.8" />
          <circle cx="18" cy="17" r="2.2" stroke="#FFFFFF" strokeWidth="1.8" />
          <path d="M8.2 11.4l7.6-3.6M8.2 12.6l7.6 3.6" stroke="#FFFFFF" strokeWidth="1.8" strokeLinecap="round" />
        </svg>
      );
      break;
    }

    case 'groq': {
      bg = '#F55036';
      isDarkTile = true;
      glyph = (
        <svg width={icon} height={icon} viewBox="0 0 24 24" fill="none">
          <path d="M16.5 8.5A6 6 0 1 0 18 12h-5.5v3.5" stroke="#FFFFFF" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      );
      break;
    }

    case 'ollama': {
      bg = '#18181B';
      isDarkTile = true;
      glyph = (
        <svg width={icon} height={icon} viewBox="0 0 24 24" fill="none">
          <path
            d="M8.5 4.5c1 0 1.8 1.1 2.1 2.6.9-.2 1.9-.2 2.8 0 .3-1.5 1.1-2.6 2.1-2.6 1.1 0 1.8 1.3 1.7 3 1.2 1.1 1.8 2.7 1.8 4.6 0 3.7-3 6.4-7 6.4s-7-2.7-7-6.4c0-1.9.6-3.5 1.8-4.6-.1-1.7.6-3 1.7-3z"
            fill="#FFFFFF"
          />
          <circle cx="9.6" cy="11.6" r="1.05" fill="#18181B" />
          <circle cx="14.4" cy="11.6" r="1.05" fill="#18181B" />
        </svg>
      );
      break;
    }

    case 'moonshot':
    case 'kimi': {
      bg = '#0F172A';
      isDarkTile = true;
      glyph = (
        <svg width={icon} height={icon} viewBox="0 0 24 24" fill="none">
          <path d="M14.8 4.4A7.6 7.6 0 1 0 19.6 16a6.4 6.4 0 0 1-4.8-11.6z" fill="#FFFFFF" />
        </svg>
      );
      break;
    }

    case 'zhipu': {
      bg = '#2563EB';
      isDarkTile = true;
      glyph = (
        <svg width={icon} height={icon} viewBox="0 0 24 24" fill="none">
          <path d="M6 7h12L6 17h12" stroke="#FFFFFF" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      );
      break;
    }

    case 'minimax': {
      bg = '#E11D48';
      isDarkTile = true;
      glyph = (
        <svg width={icon} height={icon} viewBox="0 0 24 24" fill="none">
          <path d="M4.5 16V8l4 5L12 8l3.5 5 4-5v8" stroke="#FFFFFF" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      );
      break;
    }

    case 'siliconflow': {
      bg = '#7C3AED';
      isDarkTile = true;
      glyph = (
        <svg width={icon} height={icon} viewBox="0 0 24 24" fill="none">
          <rect x="6" y="6" width="12" height="12" rx="3" stroke="#FFFFFF" strokeWidth="1.9" />
          <path d="M9 12h6M12 9v6" stroke="#FFFFFF" strokeWidth="1.9" strokeLinecap="round" />
        </svg>
      );
      break;
    }

    case 'lmstudio': {
      bg = '#0284C7';
      isDarkTile = true;
      glyph = (
        <svg width={icon} height={icon} viewBox="0 0 24 24" fill="none">
          <circle cx="8" cy="14" r="3.5" stroke="#FFFFFF" strokeWidth="1.8" />
          <path d="M10.8 11.5L18.5 5M16 7.2l2 2" stroke="#FFFFFF" strokeWidth="1.8" strokeLinecap="round" />
        </svg>
      );
      break;
    }

    case 'demo':
    case 'custom-oauth': {
      bg = '#18181B';
      isDarkTile = true;
      glyph = (
        <svg width={icon} height={icon} viewBox="0 0 24 24" fill="none">
          <circle cx="8" cy="14" r="3.5" stroke="#FFFFFF" strokeWidth="1.8" />
          <path d="M10.8 11.5L18.5 5M16 7.2l2 2" stroke="#FFFFFF" strokeWidth="1.8" strokeLinecap="round" />
        </svg>
      );
      break;
    }

    case 'aurora-theme': {
      bg = 'linear-gradient(135deg, #06B6D4 0%, #6366F1 100%)';
      isDarkTile = true;
      glyph = (
        <svg width={icon} height={icon} viewBox="0 0 24 24" fill="none">
          <path d="M12 4.2l1.8 4.2 4.4 1.8-4.4 1.8L12 16.2l-1.8-4.2-4.4-1.8 4.4-1.8z" stroke="#FFFFFF" strokeWidth="1.8" strokeLinejoin="round" />
        </svg>
      );
      break;
    }

    case 'prompt-templates': {
      bg = '#F59E0B';
      isDarkTile = true;
      glyph = (
        <svg width={icon} height={icon} viewBox="0 0 24 24" fill="none">
          <rect x="6" y="4.5" width="12" height="15" rx="2" stroke="#FFFFFF" strokeWidth="1.8" />
          <path d="M9.5 9.5h5M9.5 13h5M9.5 16.5h3" stroke="#FFFFFF" strokeWidth="1.7" strokeLinecap="round" />
        </svg>
      );
      break;
    }

    case 'asana': {
      bg = 'linear-gradient(145deg, #FF6D7B 0%, #F06A6A 100%)';
      isDarkTile = true;
      glyph = (
        <svg width={icon} height={icon} viewBox="0 0 24 24" fill="none">
          <circle cx="12" cy="7.5" r="3.2" fill="#FFFFFF" />
          <circle cx="7.2" cy="15.5" r="3.2" fill="#FFFFFF" />
          <circle cx="16.8" cy="15.5" r="3.2" fill="#FFFFFF" />
        </svg>
      );
      break;
    }

    case 'trello': {
      bg = 'linear-gradient(145deg, #0079BF 0%, #026AA7 100%)';
      isDarkTile = true;
      glyph = (
        <svg width={icon} height={icon} viewBox="0 0 24 24" fill="none">
          <rect x="4" y="4" width="16" height="16" rx="2.5" fill="rgba(255,255,255,0.22)" />
          <rect x="6.5" y="6.5" width="4.5" height="10" rx="1.2" fill="#FFFFFF" />
          <rect x="13" y="6.5" width="4.5" height="6.2" rx="1.2" fill="#FFFFFF" />
        </svg>
      );
      break;
    }

    case 'intercom': {
      bg = 'linear-gradient(145deg, #286EFA 0%, #1F54C7 100%)';
      isDarkTile = true;
      glyph = (
        <svg width={icon} height={icon} viewBox="0 0 24 24" fill="none">
          <path d="M7.5 8v5.5M10.5 6.8v7.7M13.5 6.8v7.7M16.5 8v5.5" stroke="#FFFFFF" strokeWidth="1.7" strokeLinecap="round" />
          <path d="M7 16.5c1.5 1.3 3.2 2 5 2s3.5-.7 5-2" stroke="#FFFFFF" strokeWidth="1.7" strokeLinecap="round" />
        </svg>
      );
      break;
    }

    case 'zendesk': {
      bg = '#03363D';
      isDarkTile = true;
      glyph = (
        <svg width={icon} height={icon} viewBox="0 0 24 24" fill="none">
          <path d="M4.5 6.5h6l-6 7.5V6.5z" fill="#FFFFFF" />
          <path d="M19.5 17.5h-6l6-7.5v7.5z" fill="#FFFFFF" />
          <circle cx="7.5" cy="17.5" r="2.7" fill="#FFFFFF" />
          <circle cx="16.5" cy="6.5" r="2.7" fill="#FFFFFF" />
        </svg>
      );
      break;
    }

    case 'dingtalk': {
      bg = 'linear-gradient(145deg, #1677FF 0%, #0066EE 100%)';
      isDarkTile = true;
      glyph = (
        <svg width={icon} height={icon} viewBox="0 0 24 24" fill="none">
          <path d="M17.8 9.1c-1.8-.5-4.3-1.4-6.9-2.8-1.4-.7-2.6-.2-2.7 1 0 .7.5 1.5 1.2 2.2-1.7-.4-3-.9-3.9-1.2-.8-.2-1.5.5-1.2 1.3.7 1.8 2.4 3.4 4.8 4.4l-1.3 3.1 2.7-1.7c.7.2 1.4.3 2.1.3l-.9 3.6 4.7-4.7c.7-.7 1.1-1.6 1.2-2.4.1-.8 0-1.6-.2-2.1z" fill="#FFFFFF" />
        </svg>
      );
      break;
    }

    case 'wecom': {
      bg = 'linear-gradient(145deg, #2B7BFF 0%, #17B26A 100%)';
      isDarkTile = true;
      glyph = (
        <svg width={icon} height={icon} viewBox="0 0 24 24" fill="none">
          <path d="M12 4.8c-4.3 0-7.7 2.8-7.7 6.3 0 2 .9 3.7 2.6 4.9l-.6 2.8 3-1.5c.8.2 1.7.3 2.7.3 4.3 0 7.7-2.8 7.7-6.3S16.3 4.8 12 4.8z" fill="#FFFFFF" />
          <circle cx="9.5" cy="10.8" r="1.1" fill="#17B26A" />
          <circle cx="14.5" cy="10.8" r="1.1" fill="#2B7BFF" />
        </svg>
      );
      break;
    }

    case 'composio': {
      bg = 'linear-gradient(145deg, #111827 0%, #374151 100%)';
      isDarkTile = true;
      glyph = (
        <svg width={icon} height={icon} viewBox="0 0 24 24" fill="none">
          <path d="M12 4.5l6.5 3.7v7.6L12 19.5l-6.5-3.7V8.2L12 4.5z" stroke="#FFFFFF" strokeWidth="1.8" strokeLinejoin="round" />
          <circle cx="12" cy="12" r="2.6" fill="#38BDF8" />
        </svg>
      );
      break;
    }

    case 'coding-workbench':
    case 'coding-agents': {
      bg = 'linear-gradient(145deg, #1E293B 0%, #0F172A 100%)';
      isDarkTile = true;
      glyph = (
        <svg width={icon} height={icon} viewBox="0 0 24 24" fill="none">
          <path d="M4.5 16.5L10 11L4.5 5.5" stroke="#FFFFFF" strokeWidth="2.15" strokeLinecap="round" strokeLinejoin="round" />
          <path d="M12 18.5H19.5" stroke="#38BDF8" strokeWidth="2.15" strokeLinecap="round" />
        </svg>
      );
      break;
    }

    case 'markdown-exporter':
    case 'markdown-export': {
      bg = 'linear-gradient(145deg, #0EA5E9 0%, #2563EB 100%)';
      isDarkTile = true;
      glyph = (
        <svg width={icon} height={icon} viewBox="0 0 24 24" fill="none">
          <path d="M6.5 3.5h7.2L18.5 8.3v11a1.7 1.7 0 0 1-1.7 1.7H6.5a1.7 1.7 0 0 1-1.7-1.7V5.2a1.7 1.7 0 0 1 1.7-1.7z" fill="rgba(255,255,255,0.2)" stroke="#FFFFFF" strokeWidth="1.6" strokeLinejoin="round" />
          <path d="M13.5 3.5v4.3a1 1 0 0 0 1 1h4" stroke="#FFFFFF" strokeWidth="1.5" strokeLinejoin="round" />
          <path d="M12 11.2v5.4m0 0l-2.3-2.3M12 16.6l2.3-2.3" stroke="#FFFFFF" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      );
      break;
    }

    case 'webhook-automator':
    case 'webhook': {
      bg = 'linear-gradient(145deg, #F59E0B 0%, #EA580C 100%)';
      isDarkTile = true;
      glyph = (
        <svg width={icon} height={icon} viewBox="0 0 24 24" fill="none">
          <path d="M13.2 4.3L6.6 12.6h5l-1 7.1 6.8-8.3h-5l.8-7.1z" fill="#FFFFFF" stroke="#FFFFFF" strokeWidth="1.2" strokeLinejoin="round" />
          <circle cx="5.2" cy="6.4" r="1.7" fill="rgba(255,255,255,0.85)" />
          <circle cx="18.8" cy="17.6" r="1.7" fill="rgba(255,255,255,0.85)" />
        </svg>
      );
      break;
    }

    case 'agy-remote':
    case 'antigravity-remote':
    case 'antigravity': {
      bg = '#FFFFFF';
      isDarkTile = false;
      const gId = `agy-g-${uid}`;
      const yId = `agy-y-${uid}`;
      const rId = `agy-r-${uid}`;
      const archPath =
        'M175.277 181.636c9.913 7.435 24.783 2.479 11.152-11.152-40.893-39.654-32.218-148.702-83.025-148.702-50.806 0-42.132 109.048-83.025 148.702-14.87 14.87 1.24 18.587 11.153 11.152 38.415-26.022 35.936-71.872 71.872-71.872s33.458 45.85 71.873 71.872Z';
      glyph = (
        <svg width={icon} height={icon} viewBox="0 0 207 207" fill="none">
          <path d={archPath} fill="#3186FF" />
          <path d={archPath} fill={`url(#${gId})`} />
          <path d={archPath} fill={`url(#${yId})`} />
          <path d={archPath} fill={`url(#${rId})`} />
          <defs>
            <radialGradient id={gId} cx="58" cy="76" r="56" gradientUnits="userSpaceOnUse">
              <stop offset="0" stopColor="#00B95C" stopOpacity="1" />
              <stop offset="0.5" stopColor="#00B95C" stopOpacity="0.62" />
              <stop offset="1" stopColor="#00B95C" stopOpacity="0" />
            </radialGradient>
            <radialGradient id={yId} cx="94" cy="24" r="52" gradientUnits="userSpaceOnUse">
              <stop offset="0" stopColor="#FFE432" stopOpacity="1" />
              <stop offset="0.52" stopColor="#FBBC04" stopOpacity="0.62" />
              <stop offset="1" stopColor="#FBBC04" stopOpacity="0" />
            </radialGradient>
            <radialGradient id={rId} cx="144" cy="52" r="56" gradientUnits="userSpaceOnUse">
              <stop offset="0" stopColor="#FC413D" stopOpacity="1" />
              <stop offset="0.52" stopColor="#FC413D" stopOpacity="0.62" />
              <stop offset="1" stopColor="#FC413D" stopOpacity="0" />
            </radialGradient>
          </defs>
        </svg>
      );
      break;
    }

    default: {
      const [c1, c2] = hashColorPair(key || name || 'app');
      bg = `linear-gradient(145deg, ${c1} 0%, ${c2} 100%)`;
      isDarkTile = true;
      const ic = (iconName || '').trim().toLowerCase();
      if (ic === 'terminal' || ic === 'code') {
        glyph = (
          <svg width={icon} height={icon} viewBox="0 0 24 24" fill="none">
            <path d="M4.5 16.5L10 11L4.5 5.5" stroke="#FFFFFF" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" />
            <path d="M12 18.5H19.5" stroke="#FFFFFF" strokeWidth="2.1" strokeLinecap="round" />
          </svg>
        );
      } else if (ic === 'monitor' || ic === 'desktop') {
        glyph = (
          <svg width={icon} height={icon} viewBox="0 0 24 24" fill="none">
            <rect x="3" y="4.5" width="18" height="12" rx="2.2" stroke="#FFFFFF" strokeWidth="1.8" />
            <path d="M8.5 19.5h7M12 16.5v3" stroke="#FFFFFF" strokeWidth="1.8" strokeLinecap="round" />
          </svg>
        );
      } else if (ic === 'download' || ic === 'file-text') {
        glyph = (
          <svg width={icon} height={icon} viewBox="0 0 24 24" fill="none">
            <path d="M12 4.5v10.5m0 0l-4-4m4 4l4-4M5 18.5h14" stroke="#FFFFFF" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        );
      } else if (ic === 'webhook' || ic === 'zap') {
        glyph = (
          <svg width={icon} height={icon} viewBox="0 0 24 24" fill="none">
            <path d="M13 3.5L5.8 13h5.4l-.8 7.5L18.2 11h-5.4L13 3.5z" fill="#FFFFFF" />
          </svg>
        );
      } else if (ic === 'sparkles' || ic === 'wand') {
        glyph = (
          <svg width={icon} height={icon} viewBox="0 0 24 24" fill="none">
            <path d="M12 3.5l1.9 5.6L19.5 11l-5.6 1.9L12 18.5l-1.9-5.6L4.5 11l5.6-1.9L12 3.5z" fill="#FFFFFF" />
          </svg>
        );
      } else if (ic === 'palette') {
        glyph = (
          <svg width={icon} height={icon} viewBox="0 0 24 24" fill="none">
            <path d="M12 3.8a8.2 8.2 0 1 0 0 16.4c1.3 0 2-.7 2-1.6 0-.5-.2-.9-.5-1.3-.3-.4-.4-.7-.4-1.1 0-.9.7-1.5 1.6-1.5h1.9a3.6 3.6 0 0 0 3.6-3.6C20.2 7.2 16.5 3.8 12 3.8z" stroke="#FFFFFF" strokeWidth="1.7" />
            <circle cx="8.2" cy="10.2" r="1.2" fill="#FFFFFF" />
            <circle cx="11.6" cy="7.9" r="1.2" fill="#FFFFFF" />
            <circle cx="15.5" cy="9.7" r="1.2" fill="#FFFFFF" />
          </svg>
        );
      } else if (ic === 'globe') {
        glyph = (
          <svg width={icon} height={icon} viewBox="0 0 24 24" fill="none">
            <circle cx="12" cy="12" r="8" stroke="#FFFFFF" strokeWidth="1.8" />
            <ellipse cx="12" cy="12" rx="3.4" ry="8" stroke="#FFFFFF" strokeWidth="1.5" />
            <path d="M4.5 12h15" stroke="#FFFFFF" strokeWidth="1.5" />
          </svg>
        );
      } else if (ic === 'bot' || ic === 'cpu') {
        glyph = (
          <svg width={icon} height={icon} viewBox="0 0 24 24" fill="none">
            <rect x="5" y="7" width="14" height="11" rx="3" stroke="#FFFFFF" strokeWidth="1.8" />
            <path d="M12 4v3M9.5 12.5h.01M14.5 12.5h.01" stroke="#FFFFFF" strokeWidth="2.1" strokeLinecap="round" />
          </svg>
        );
      } else if (ic === 'database') {
        glyph = (
          <svg width={icon} height={icon} viewBox="0 0 24 24" fill="none">
            <ellipse cx="12" cy="6.5" rx="6.5" ry="2.6" stroke="#FFFFFF" strokeWidth="1.7" />
            <path d="M5.5 6.5v11c0 1.4 2.9 2.6 6.5 2.6s6.5-1.2 6.5-2.6v-11M5.5 12c0 1.4 2.9 2.6 6.5 2.6s6.5-1.2 6.5-2.6" stroke="#FFFFFF" strokeWidth="1.7" />
          </svg>
        );
      } else if (ic === 'shield') {
        glyph = (
          <svg width={icon} height={icon} viewBox="0 0 24 24" fill="none">
            <path d="M12 3.8l7 2.8v5.2c0 4.4-2.9 7.4-7 8.8-4.1-1.4-7-4.4-7-8.8V6.6l7-2.8z" stroke="#FFFFFF" strokeWidth="1.8" strokeLinejoin="round" />
          </svg>
        );
      } else if (ic === 'puzzle') {
        glyph = (
          <svg width={icon} height={icon} viewBox="0 0 24 24" fill="none">
            <path d="M10 4.5a2 2 0 1 1 4 0V6h4v4h-1.5a2 2 0 1 0 0 4H18v4h-4v-1.5a2 2 0 1 0-4 0V18H6v-4h1.5a2 2 0 1 0 0-4H6V6h4V4.5z" stroke="#FFFFFF" strokeWidth="1.6" strokeLinejoin="round" />
          </svg>
        );
      } else {
        const initial = (name || id || 'M').trim().charAt(0).toUpperCase() || 'M';
        glyph = (
          <span className={`${text} font-bold text-white leading-none select-none`}>
            {initial}
          </span>
        );
      }
      break;
    }
  }

  return (
    <div
      aria-hidden="true"
      className={`${box} shrink-0 inline-flex items-center justify-center relative overflow-hidden shadow-[0_1px_3px_rgba(0,0,0,0.08)] ${
        isDarkTile
          ? 'ring-1 ring-inset ring-white/15'
          : 'ring-1 ring-inset ring-black/[0.08] dark:ring-white/[0.14]'
      } ${className}`}
      style={{ background: bg }}
    >
      {glyph}
    </div>
  );
};
