import { AGENT_PLAN_BASE, AGENT_PLAN_MODELS, VOLCENGINE_AGENT_PLAN } from '../../kernel/provider-catalog.js';
import type { MediaSectionKey } from './types.js';

const AGENT_PLAN_VOICE = 'zh_female_vv_uranus_bigtts';

export interface MediaShortcutBinding {
  section: MediaSectionKey;
  model: string;
  voice?: string;
  endpoint?: string;
  language?: string;
  size?: string;
  resolution?: string;
  aspectRatio?: string;
  duration?: number;
}

export interface MediaShortcutQuickAction {
  id: 'fetch-voices';
  label: string;
  labelZh: string;
  section: MediaSectionKey;
  autoRunOnSetup?: boolean;
}

export interface MediaShortcutPreset {
  id: string;
  catalogPresetId: string;
  providerKind: string;
  name: string;
  nameZh: string;
  iconKey: string;
  badge?: string;
  badgeZh?: string;
  description: string;
  descriptionZh: string;
  requiresKey: boolean;
  baseUrl: string;
  extraEndpoints?: Record<string, string>;
  docsUrl?: string;
  bindings: MediaShortcutBinding[];
  quickActions?: MediaShortcutQuickAction[];
}

export const MEDIA_SHORTCUT_PRESETS: readonly MediaShortcutPreset[] = [
  {
    id: 'fish-audio',
    catalogPresetId: 'fish-audio',
    providerKind: 'fish',
    name: 'Fish Audio',
    nameZh: 'Fish Audio',
    iconKey: 'fishaudio',
    badge: 'TTS + STT + Voice Library',
    badgeZh: '免费 TTS / 音色库',
    description: 'Auto-fill Fish Audio baseUrl, /v1/tts & /v1/asr endpoints, s3-pro-free & one-click voice library sync.',
    descriptionZh: '一键填好 Fish Audio baseUrl、TTS/ASR 端点与默认模型，并支持直接拉取音色库。',
    requiresKey: true,
    baseUrl: 'https://api.fish.audio/v1',
    extraEndpoints: {
      tts: 'https://api.fish.audio/v1/tts',
      stt: 'https://api.fish.audio/v1/asr',
    },
    docsUrl: 'https://fish.audio/app/api-keys/',
    bindings: [
      { section: 'tts', model: 's3-pro-free', endpoint: 'https://api.fish.audio/v1/tts' },
      { section: 'stt', model: 'asr', endpoint: 'https://api.fish.audio/v1/asr', language: 'auto' },
    ],
    quickActions: [
      { id: 'fetch-voices', label: 'Fetch Voice Library', labelZh: '一键拉取音色库', section: 'tts', autoRunOnSetup: true },
    ],
  },
  {
    id: VOLCENGINE_AGENT_PLAN.id,
    catalogPresetId: VOLCENGINE_AGENT_PLAN.id,
    providerKind: VOLCENGINE_AGENT_PLAN.id,
    name: VOLCENGINE_AGENT_PLAN.name,
    nameZh: VOLCENGINE_AGENT_PLAN.nameZh,
    iconKey: VOLCENGINE_AGENT_PLAN.iconKey,
    description: VOLCENGINE_AGENT_PLAN.description,
    descriptionZh: VOLCENGINE_AGENT_PLAN.descriptionZh,
    requiresKey: true,
    baseUrl: AGENT_PLAN_BASE,
    extraEndpoints: VOLCENGINE_AGENT_PLAN.extraEndpoints,
    docsUrl: VOLCENGINE_AGENT_PLAN.docsUrl,
    bindings: [
      { section: 'tts', model: AGENT_PLAN_MODELS.tts, voice: AGENT_PLAN_VOICE },
      { section: 'imageGen', model: AGENT_PLAN_MODELS.imageGen, size: '2K' },
      { section: 'videoGen', model: AGENT_PLAN_MODELS.videoGen, resolution: '720p', aspectRatio: '16:9', duration: 5 },
    ],
  },
  {
    id: 'openrouter-free',
    catalogPresetId: 'openrouter-free',
    providerKind: 'openrouter',
    name: 'OpenRouter',
    nameZh: 'OpenRouter',
    iconKey: 'openrouter',
    badge: 'TTS / STT / Image / Video',
    badgeZh: '全模态聚合 (:free)',
    description: 'Unified OpenRouter provider bound to Fish Audio / OpenAI TTS, Whisper STT, Image & Video models.',
    descriptionZh: '一键接入 OpenRouter 统一供应商并绑定 TTS (fish-audio/s3-pro:free)、STT、生图与视频生成。',
    requiresKey: true,
    baseUrl: 'https://openrouter.ai/api/v1',
    extraEndpoints: {
      openai: 'https://openrouter.ai/api/v1',
      anthropic: 'https://openrouter.ai/api',
      tts: 'https://openrouter.ai/api/v1/audio/speech',
      stt: 'https://openrouter.ai/api/v1/audio/transcriptions',
      image: 'https://openrouter.ai/api/v1/chat/completions',
      video: 'https://openrouter.ai/api/v1/videos',
    },
    docsUrl: 'https://openrouter.ai/keys',
    bindings: [
      { section: 'tts', model: 'fish-audio/s3-pro:free', endpoint: 'https://openrouter.ai/api/v1/audio/speech' },
      { section: 'stt', model: 'openai/whisper-large-v3', endpoint: 'https://openrouter.ai/api/v1/audio/transcriptions', language: 'auto' },
      { section: 'imageGen', model: 'google/gemini-2.5-flash-image', endpoint: 'https://openrouter.ai/api/v1/chat/completions', size: '1024x1024' },
      { section: 'videoGen', model: 'bytedance/seedance-2.6-flash', endpoint: 'https://openrouter.ai/api/v1/videos', resolution: '720p', aspectRatio: '16:9', duration: 5 },
    ],
    quickActions: [
      { id: 'fetch-voices', label: 'Fetch Model Voices', labelZh: '获取模型音色', section: 'tts', autoRunOnSetup: false },
    ],
  },
  {
    id: 'openai-official',
    catalogPresetId: 'openai-official',
    providerKind: 'openai',
    name: 'OpenAI',
    nameZh: 'OpenAI',
    iconKey: 'openai',
    badge: 'TTS / STT / Image / Realtime',
    badgeZh: '官方全模态',
    description: 'Official OpenAI API for TTS, Whisper STT, GPT Image 1 & Realtime Voice.',
    descriptionZh: '一键配置 OpenAI 官方语音合成、Whisper 识别、GPT Image 与实时语音。',
    requiresKey: true,
    baseUrl: 'https://api.openai.com/v1',
    extraEndpoints: {
      tts: 'https://api.openai.com/v1/audio/speech',
      stt: 'https://api.openai.com/v1/audio/transcriptions',
      image: 'https://api.openai.com/v1/images/generations',
      realtime: 'wss://api.openai.com/v1/realtime',
    },
    docsUrl: 'https://platform.openai.com/api-keys',
    bindings: [
      { section: 'tts', model: 'tts-1', voice: 'alloy', endpoint: 'https://api.openai.com/v1/audio/speech' },
      { section: 'stt', model: 'whisper-1', endpoint: 'https://api.openai.com/v1/audio/transcriptions', language: 'auto' },
      { section: 'imageGen', model: 'gpt-image-1', endpoint: 'https://api.openai.com/v1/images/generations', size: '1024x1024' },
      { section: 'realtimeVoice', model: 'gpt-4o-realtime-preview', voice: 'alloy', endpoint: 'wss://api.openai.com/v1/realtime' },
    ],
    quickActions: [
      { id: 'fetch-voices', label: 'Load OpenAI Voices', labelZh: '载入内置音色', section: 'tts', autoRunOnSetup: false },
    ],
  },
  {
    id: 'elevenlabs',
    catalogPresetId: 'elevenlabs',
    providerKind: 'elevenlabs',
    name: 'ElevenLabs',
    nameZh: 'ElevenLabs',
    iconKey: 'elevenlabs',
    badge: 'TTS / STT / Account Voices',
    badgeZh: '高表现力语音',
    description: 'ElevenLabs Multilingual TTS, Scribe STT & account voice sync.',
    descriptionZh: '一键配置 ElevenLabs 语音合成与 Scribe 识别，并同步账号音色库。',
    requiresKey: true,
    baseUrl: 'https://api.elevenlabs.io/v1',
    extraEndpoints: {
      tts: 'https://api.elevenlabs.io/v1/text-to-speech',
      stt: 'https://api.elevenlabs.io/v1/speech-to-text',
    },
    docsUrl: 'https://elevenlabs.io/app/settings/api-keys',
    bindings: [
      { section: 'tts', model: 'eleven_multilingual_v2', voice: '21m00Tcm4TlvDq8ikWAM', endpoint: 'https://api.elevenlabs.io/v1/text-to-speech' },
      { section: 'stt', model: 'scribe_v1', endpoint: 'https://api.elevenlabs.io/v1/speech-to-text', language: 'auto' },
    ],
    quickActions: [
      { id: 'fetch-voices', label: 'Fetch Account Voices', labelZh: '拉取账号音色', section: 'tts', autoRunOnSetup: true },
    ],
  },
  {
    id: 'aliyun-bailian',
    catalogPresetId: 'aliyun-bailian',
    providerKind: 'dashscope',
    name: 'Alibaba Bailian (DashScope)',
    nameZh: '阿里云百炼 (DashScope)',
    iconKey: 'bailian',
    badge: 'CosyVoice / Paraformer / Wanx',
    badgeZh: '国内直连全模态',
    description: 'Alibaba Cloud DashScope for CosyVoice TTS, Paraformer STT & Wanx Image.',
    descriptionZh: '一键配置阿里云百炼 CosyVoice 音色、Paraformer 识别与万相生图。',
    requiresKey: true,
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    docsUrl: 'https://bailian.console.aliyun.com/?apiKey=1',
    bindings: [
      { section: 'tts', model: 'cosyvoice-v2', voice: 'longxiaochun_v2' },
      { section: 'stt', model: 'paraformer-v2', language: 'zh' },
      { section: 'imageGen', model: 'wanx2.1-t2i-turbo', size: '1024x1024' },
    ],
    quickActions: [
      { id: 'fetch-voices', label: 'Load Bailian Voices', labelZh: '载入百炼音色', section: 'tts', autoRunOnSetup: true },
    ],
  },
  {
    id: 'siliconflow-free',
    catalogPresetId: 'siliconflow-free',
    providerKind: 'siliconflow',
    name: 'SiliconFlow',
    nameZh: '硅基流动 (SiliconFlow)',
    iconKey: 'siliconflow',
    badge: 'CosyVoice2 / SenseVoice / FLUX',
    badgeZh: '国内免费专区',
    description: 'SiliconFlow multi-modal API for CosyVoice2 TTS, SenseVoice STT & FLUX Image.',
    descriptionZh: '一键配置硅基流动 CosyVoice2 合成、SenseVoice 识别与 FLUX 生图。',
    requiresKey: true,
    baseUrl: 'https://api.siliconflow.cn/v1',
    docsUrl: 'https://cloud.siliconflow.cn/account/ak',
    bindings: [
      { section: 'tts', model: 'FunAudioLLM/CosyVoice2-0.5B', voice: 'FunAudioLLM/CosyVoice2-0.5B:alex' },
      { section: 'stt', model: 'FunAudioLLM/SenseVoiceSmall', language: 'zh' },
      { section: 'imageGen', model: 'black-forest-labs/FLUX.1-schnell', size: '1024x1024' },
    ],
    quickActions: [
      { id: 'fetch-voices', label: 'Load CosyVoice2 Voices', labelZh: '载入预设音色', section: 'tts', autoRunOnSetup: true },
    ],
  },
  {
    id: 'deepgram',
    catalogPresetId: 'deepgram',
    providerKind: 'deepgram',
    name: 'Deepgram',
    nameZh: 'Deepgram',
    iconKey: 'deepgram',
    badge: 'Nova-2/3 STT + Aura TTS',
    badgeZh: '超低延迟语音',
    description: 'Deepgram low-latency Nova STT and Aura TTS.',
    descriptionZh: '一键配置 Deepgram Nova 语音识别与 Aura 语音合成。',
    requiresKey: true,
    baseUrl: 'https://api.deepgram.com/v1',
    extraEndpoints: {
      stt: 'https://api.deepgram.com/v1/listen',
      tts: 'https://api.deepgram.com/v1/speak',
    },
    docsUrl: 'https://console.deepgram.com/',
    bindings: [
      { section: 'stt', model: 'nova-2', endpoint: 'https://api.deepgram.com/v1/listen', language: 'auto' },
      { section: 'tts', model: 'aura-2-thalia-en', endpoint: 'https://api.deepgram.com/v1/speak' },
    ],
  },
  {
    id: 'fal-ai',
    catalogPresetId: 'fal-ai',
    providerKind: 'fal',
    name: 'Fal.ai',
    nameZh: 'Fal.ai',
    iconKey: 'fal',
    badge: 'FLUX Image Gen',
    badgeZh: '高速生图',
    description: 'Fal.ai serverless FLUX image generation.',
    descriptionZh: '一键配置 Fal.ai Serverless FLUX 图像生成。',
    requiresKey: true,
    baseUrl: 'https://fal.run',
    docsUrl: 'https://fal.ai/dashboard/keys',
    bindings: [
      { section: 'imageGen', model: 'fal-ai/flux-pro/v1.1', endpoint: 'https://fal.run', size: '1024x1024' },
    ],
  },
];

export function getMediaShortcutPreset(id: string): MediaShortcutPreset | undefined {
  const key = (id || '').trim().toLowerCase();
  if (!key) return undefined;
  return MEDIA_SHORTCUT_PRESETS.find(
    (s) => s.id.toLowerCase() === key || s.catalogPresetId.toLowerCase() === key,
  );
}
