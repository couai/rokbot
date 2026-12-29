import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  Bell,
  Brain,
  Camera,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Clock,
  Copy,
  Cpu,
  ExternalLink,
  FileText,
  FolderOpen,
  LineChart,
  Loader2,
  Monitor,
  Pencil,
  Phone,
  Plus,
  RefreshCw,
  RotateCcw,
  Trash2,
  Upload,
  Wand2,
  Wrench,
  X,
} from 'lucide-react';
import { BOT_AVATAR_STYLES, type BotAvatarStyleId } from '@rokbot/design-tokens';
import type {
  AgentSummary,
  EffortLevel,
  ModelSummaryProfile,
  RouteFallback,
  UsageReportResponse,
  WorkflowSummary,
} from '@rokbot/protocol';
import { CANONICAL_SWATCH_LIST, PICKER_AVATAR_SHAPES, resolveAvatarShape } from '@/lib/avatar-shapes';
import { focusInputElement } from '@/lib/desktop-focus';
import {
  USAGE_COMPOSITION_COLORS,
  contextHealthColor,
  formatClockTime,
  formatCacheHitPct,
  formatCompactCount,
  formatDeltaPct,
  formatKindLabel,
  formatLatencyMs,
  formatSpeedTps,
  formatTokenShort,
  resolveRequestCacheHitRate,
  resolveRequestOutputTps,
  normalizeContextBreakdown,
  resolveContextCategoryStyle,
  usageSeriesColor,
} from '@/lib/usage-palette';
import {
  detailCacheKeys,
  fetchWithSwr,
  getBotDetailCacheValue,
  getDetailScrollTop,
  invalidateBotDetailCacheKey,
  setBotDetailCache,
  setDetailScrollTop,
} from '@/lib/bot-detail-cache';
import {
  ContextWindowVisualizer,
  TokenCompositionBar,
  UsageStackedTrendChart,
  type UsageBucketLike,
  type UsageTrendMode,
} from '@/components/usage/UsageCharts';
import { bi } from '@/lib/i18n';
import { useChatStore } from '@/stores/chat-store';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore, type RightPanelTab } from '@/stores/ui-store';
import { api, getDesktopBridge, isMacDesktopFrameless, isWindowsDesktopOverlay, type ContextOverviewItem } from '@/transport';
import {
  RokBotLivingAvatar,
  resolveAvatarStyle,
} from '@/components/common/LivingAvatar';
import { Modal } from '@/components/common/Modal';
import { MarkdownContent } from '@/components/chat/MarkdownContent';
import { MarkdownDocumentEditor } from '@/components/common/MarkdownDocumentEditor';
import { RokBotSwitch } from '@/components/common/RokBotSwitch';
import { RokBotSelect } from '@/components/common/RokBotSelect';
import { HostModelPicker } from '@/components/common/HostModelPicker';
import { ModelBrandIcon, resolveProfileBrandKey, formatShortContext } from '@/components/common/model-brand-icons';
import { SegmentedTabs } from '@/components/common/SegmentedTabs';
import { AvatarPhotoCropperModal } from './AvatarPhotoCropperModal';
import { SkillsPanel } from './SkillsPanel';
import {
  BotToolsSubTab,
  ComputerSubTab,
  ContextSubTab,
  LibrarySubTab,
  RoutinesSubTab,
} from './BotDetailSubTabs';

export interface BotVoiceOption {
  id: string;
  name: string;
  language?: string;
}

export const FALLBACK_BOT_VOICES: BotVoiceOption[] = [
  { id: 'alloy', name: 'Alloy' },
  { id: 'echo', name: 'Echo' },
  { id: 'fable', name: 'Fable' },
  { id: 'onyx', name: 'Onyx' },
  { id: 'nova', name: 'Nova' },
  { id: 'shimmer', name: 'Shimmer' },
];

export const BOT_VOICE_SPEED_OPTIONS = [0.75, 1.0, 1.25, 1.5, 2.0] as const;

export function resolveBotVoiceProfile(agent: AgentSummary | null | undefined): {
  voiceId: string;
  voiceSpeed: number;
} {
  if (!agent) return { voiceId: '', voiceSpeed: 1.0 };
  const ext = agent as AgentSummary & {
    voiceId?: string;
    voiceSpeed?: number;
    voice?: { id?: string; voiceId?: string; speed?: number };
  };
  const rawVoiceId =
    (typeof ext.voiceId === 'string' && ext.voiceId.trim()) ||
    (typeof ext.voice?.voiceId === 'string' && ext.voice.voiceId.trim()) ||
    (typeof ext.voice?.id === 'string' && ext.voice.id.trim()) ||
    '';
  const rawSpeed =
    typeof ext.voiceSpeed === 'number' && Number.isFinite(ext.voiceSpeed)
      ? ext.voiceSpeed
      : typeof ext.voice?.speed === 'number' && Number.isFinite(ext.voice.speed)
        ? ext.voice.speed
        : 1.0;
  const clampedSpeed = Math.max(0.5, Math.min(2.0, Math.round(rawSpeed * 100) / 100));
  return { voiceId: rawVoiceId, voiceSpeed: clampedSpeed };
}

const CANONICAL_AVATAR_SWATCHES = CANONICAL_SWATCH_LIST;

function resolveCanonicalStyle(raw?: string | null): BotAvatarStyleId {
  return resolveAvatarStyle(raw);
}

const AI_AVATAR_PRESETS: ReadonlyArray<{ id: string; zh: string; en: string; promptZh: string; promptEn: string }> = [
  {
    id: 'cyber-engineer',
    zh: '赛博工程师',
    en: 'Cyber Engineer',
    promptZh: '赛博朋克风格的友善机器人工程师头像，干净极简插画',
    promptEn: 'Friendly cyberpunk robot engineer avatar, clean minimal illustration',
  },
  {
    id: 'starry-cat',
    zh: '星空猫咪',
    en: 'Starry Cat',
    promptZh: '星空主题的可爱猫咪助手头像，柔和发光质感',
    promptEn: 'Cute starry night cat assistant avatar, soft glowing palette',
  },
  {
    id: 'warm-shiba',
    zh: '温暖柴犬',
    en: 'Warm Shiba',
    promptZh: '温暖治愈的微笑柴犬头像，现代扁平插画风格',
    promptEn: 'Warm smiling shiba inu avatar, modern flat vector illustration',
  },
  {
    id: 'minimal-geo',
    zh: '极简几何',
    en: 'Minimal Geo',
    promptZh: '极简几何流体美学头像，高级渐变配色',
    promptEn: 'Minimal geometric fluid aesthetic avatar, crisp gradient colors',
  },
];

function fileToBase64Png(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const res = String(reader.result ?? '');
      const comma = res.indexOf(',');
      resolve(comma >= 0 ? res.slice(comma + 1) : res);
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

async function fileToResizedPngBase64(file: File, targetSize = 256): Promise<string> {
  if (typeof document === 'undefined' || typeof Image === 'undefined' || typeof URL.createObjectURL !== 'function') {
    return fileToBase64Png(file);
  }
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      const timer = setTimeout(() => reject(new Error('decode-timeout')), 2000);
      el.onload = () => {
        clearTimeout(timer);
        resolve(el);
      };
      el.onerror = () => {
        clearTimeout(timer);
        reject(new Error('decode-error'));
      };
      el.src = objectUrl;
    });
    const canvas = document.createElement('canvas');
    canvas.width = targetSize;
    canvas.height = targetSize;
    const ctx = canvas.getContext('2d');
    if (!ctx) return fileToBase64Png(file);
    const iw = img.naturalWidth || img.width || targetSize;
    const ih = img.naturalHeight || img.height || targetSize;
    const scale = Math.max(targetSize / iw, targetSize / ih);
    const sw = targetSize / scale;
    const sh = targetSize / scale;
    const sx = (iw - sw) / 2;
    const sy = (ih - sh) / 2;
    ctx.drawImage(img, sx, sy, sw, sh, 0, 0, targetSize, targetSize);
    const dataUrl = canvas.toDataURL('image/png');
    const comma = dataUrl.indexOf(',');
    return comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
  } catch {
    return fileToBase64Png(file);
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

const BotDetailPanelInner: React.FC<{ isCompact?: boolean; isVisible?: boolean }> = ({
  isCompact = false,
  isVisible = true,
}) => {
  const lang = useSessionStore((s) => s.lang);
  const modelSummary = useSessionStore((s) => s.modelSummary);
  const loadModelSummary = useSessionStore((s) => s.loadModelSummary);
  const switchBotModelRoute = useSessionStore((s) => s.switchBotModelRoute);
  const agents = useRosterStore((s) => s.agents);
  const selectedAgentId = useRosterStore((s) => s.selectedAgentId);
  const loadAgents = useRosterStore((s) => s.loadAgents);
  const upsertAgent = useRosterStore((s) => s.upsertAgent);
  const deleteAgents = useRosterStore((s) => s.deleteAgents);

  const tab = useUiStore((s) => s.rightPanelTab);
  const setTab = useUiStore((s) => s.setRightPanelTab);
  const setRightPanelOpen = useUiStore((s) => s.setRightPanelOpen);
  const setMobileView = useUiStore((s) => s.setMobileView);
  const setVoiceCallAgentId = useUiStore((s) => s.setVoiceCallAgentId);
  const setNewGroupOpen = useUiStore((s) => s.setNewGroupOpen);
  const openFullUsage = useUiStore((s) => s.openFullUsage);
  const pushToast = useUiStore((s) => s.pushToast);

  const agent = agents.find((a) => a.id === selectedAgentId) ?? null;
  const agentId = agent?.id ?? null;
  const isGroup = Boolean(agent?.isGroup);
  const chatEntriesCount = useChatStore((s) =>
    agentId ? (s.entriesByAgent[agentId]?.length ?? 0) : 0,
  );
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);

  const [localSubView, setLocalSubView] = useState<'model' | 'usage' | 'context' | 'persona' | null>(null);
  const [usageRange, setUsageRange] = useState<'today' | '7d' | '30d' | 'all'>('today');
  const [usageTrendMode, setUsageTrendMode] = useState<UsageTrendMode>('type');
  const [contextChartMode, setContextChartMode] = useState<'treemap' | 'grid'>('treemap');
  const [editOpen, setEditOpen] = useState(false);
  const editNameInputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!editOpen) return;
    const raf = requestAnimationFrame(() => {
      focusInputElement(editNameInputRef.current, { moveCaretToEnd: true });
    });
    return () => cancelAnimationFrame(raf);
  }, [editOpen]);
  const [editName, setEditName] = useState('');
  const [editTitle, setEditTitle] = useState('');
  const [editDesc, setEditDesc] = useState('');
  const [instructionsOpen, setInstructionsOpen] = useState(false);
  const [instructionsDraft, setInstructionsDraft] = useState('');
  const [instructionsSaving, setInstructionsSaving] = useState(false);
  const [editVoiceId, setEditVoiceId] = useState('');
  const [editVoiceSpeed, setEditVoiceSpeed] = useState(1.0);
  const [voiceOptions, setVoiceOptions] = useState<BotVoiceOption[]>(FALLBACK_BOT_VOICES);

  const [avatarModalOpen, setAvatarModalOpen] = useState(false);
  const [studioTab, setStudioTab] = useState<'custom' | 'photo' | 'ai'>('custom');
  const [avatarPrompt, setAvatarPrompt] = useState('');
  const [avatarGenerating, setAvatarGenerating] = useState(false);
  const [avatarUploading, setAvatarUploading] = useState(false);
  const [generatedPreview, setGeneratedPreview] = useState<string | null>(null);
  const [cropFile, setCropFile] = useState<File | null>(null);
  const [cropInitialSrc, setCropInitialSrc] = useState<string | null>(null);
  const [cropperOpen, setCropperOpen] = useState(false);

  const [fallbackSummary, setFallbackSummary] = useState<{
    profiles: ModelSummaryProfile[];
    defaultProfileId: string;
    defaultEffort: EffortLevel;
    botRoutes: Record<string, { profileId: string; effort?: EffortLevel; fallbacks?: RouteFallback[] }>;
  } | null>(null);
  const [modelUpdating, setModelUpdating] = useState(false);
  const [memberAddOpen, setMemberAddOpen] = useState(false);

  const [contextDetail, setContextDetail] = useState<ContextOverviewItem | null>(() =>
    agentId && !isGroup
      ? (getBotDetailCacheValue<ContextOverviewItem | null>(detailCacheKeys.contextDetail(agentId)) ?? null)
      : null,
  );
  const [contextLoading, setContextLoading] = useState(false);
  const [compacting, setCompacting] = useState(false);
  const [slimming, setSlimming] = useState(false);
  const [busyWorkerId, setBusyWorkerId] = useState<string | null>(null);
  const [selectedWorkerId, setSelectedWorkerId] = useState<string | null>(null);
  const [compactMenuOpen, setCompactMenuOpen] = useState(false);
  const [usageReport, setUsageReport] = useState<UsageReportResponse | null>(() =>
    agentId && !isGroup
      ? (getBotDetailCacheValue<UsageReportResponse | null>(
          detailCacheKeys.usageReport(agentId, 'today'),
        ) ?? null)
      : null,
  );
  const [usageLoading, setUsageLoading] = useState(false);

  const [workflows, setWorkflows] = useState<WorkflowSummary[]>(() =>
    agentId ? (getBotDetailCacheValue<WorkflowSummary[]>(detailCacheKeys.workflows(agentId)) ?? []) : [],
  );
  const [proactiveCfg, setProactiveCfg] = useState<Record<string, unknown>>(() =>
    agentId
      ? (getBotDetailCacheValue<Record<string, unknown>>(detailCacheKeys.proactiveCfg(agentId)) ?? {})
      : {},
  );

  useEffect(() => {
    setLocalSubView(null);
    setMemberAddOpen(false);
    setSelectedWorkerId(null);
    setCompactMenuOpen(false);
    useUiStore.setState((s) => (s.rightPanelTab === 'computer' ? { rightPanelTab: 'detail' } : s));
  }, [selectedAgentId]);

  const agentName = agent?.name ?? '';
  const agentTitle = agent?.title ?? '';
  const agentDesc = agent?.description ?? '';
  const agentVoiceProfile = agent ? resolveBotVoiceProfile(agent) : null;
  const agentVoiceId = agentVoiceProfile?.voiceId ?? '';
  const agentVoiceSpeed = agentVoiceProfile?.voiceSpeed ?? 1;

  useEffect(() => {
    if (!agentId) return;
    setEditName(agentName);
    setEditTitle(agentTitle);
    setEditDesc(agentDesc);
    setEditVoiceId(agentVoiceId);
    setEditVoiceSpeed(agentVoiceSpeed);
  }, [agentId, agentName, agentTitle, agentDesc, agentVoiceId, agentVoiceSpeed]);

  useEffect(() => {
    if (!editOpen || !agentId || isGroup) return;
    const currentAgent = useRosterStore.getState().agents.find((a) => a.id === agentId);
    if (currentAgent) {
      const vp = resolveBotVoiceProfile(currentAgent);
      setEditVoiceId(vp.voiceId);
      setEditVoiceSpeed(vp.voiceSpeed);
    }
    let cancelled = false;
    void api
      .getVoiceOptions()
      .then((res) => {
        if (!cancelled && Array.isArray(res?.voices) && res.voices.length > 0) {
          setVoiceOptions(res.voices);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [editOpen, agentId, isGroup]);

  const loadContext = useCallback(
    (force = false, workerId?: string | null) => {
      if (!agentId || isGroup) {
        setContextDetail(null);
        setContextLoading(false);
        return;
      }
      const targetWorkerId = workerId === undefined ? selectedWorkerId : workerId;
      const key = detailCacheKeys.contextDetail(agentId);
      if (targetWorkerId) {
        setContextLoading(true);
        void api
          .getContextDetail(agentId, true, targetWorkerId)
          .then((res) => setContextDetail(res))
          .catch(() => undefined)
          .finally(() => setContextLoading(false));
        return;
      }
      const cached = getBotDetailCacheValue<ContextOverviewItem | null>(key);
      if (cached !== undefined) {
        setContextDetail(cached);
        setContextLoading(false);
      } else {
        setContextLoading(true);
      }
      void fetchWithSwr(key, () => api.getContextDetail(agentId, true), { force })
        .then((res) => setContextDetail(res))
        .catch(() => {
          if (cached === undefined) setContextDetail(null);
        })
        .finally(() => setContextLoading(false));
    },
    [agentId, isGroup, selectedWorkerId],
  );

  useEffect(() => {
    if (!agentId || isGroup) {
      setFallbackSummary(null);
      setContextDetail(null);
      return;
    }
    let cancelled = false;
    void loadModelSummary().then((summary) => {
      if (cancelled || summary) return;
      void api
        .getModelConfig()
        .then((res) => {
          if (cancelled) return;
          const providerMap = new Map(
            (res.config.providers ?? []).map((pr) => [pr.id, pr]),
          );
          const mappedProfiles: ModelSummaryProfile[] = (res.config.profiles ?? []).map((p) => {
            const prov = providerMap.get(p.providerId);
            return {
              id: p.id,
              name: p.name,
              providerId: p.providerId,
              providerName: prov?.name ?? p.providerId,
              model: p.model,
              authType: prov?.authType ?? 'api-key',
              ...(p.efforts ? { efforts: p.efforts } : {}),
              ...(p.contextWindowTokens !== undefined
                ? { contextWindowTokens: p.contextWindowTokens }
                : {}),
              ...(p.summaryThresholdTokens !== undefined
                ? { summaryThresholdTokens: p.summaryThresholdTokens }
                : {}),
            };
          });
          setFallbackSummary({
            profiles: mappedProfiles,
            defaultProfileId: res.config.defaultRoute?.profileId ?? '',
            defaultEffort: (res.config.defaultRoute?.effort ?? 'default') as EffortLevel,
            botRoutes: res.config.botRoutes ?? {},
          });
        })
        .catch(() => undefined);
    });
    loadContext(false);
    // Defer secondary tab cache warm-up so switching bots paints the transcript at 60fps first.
    const warmTimer = window.setTimeout(() => {
      if (cancelled) return;
      if (typeof api.getBotToolPermissions === 'function') {
        void fetchWithSwr(detailCacheKeys.toolPerms(agentId), () =>
          api.getBotToolPermissions(agentId),
        ).catch(() => undefined);
      }
      if (typeof api.listConnectors === 'function') {
        void fetchWithSwr(detailCacheKeys.connectors(), () => api.listConnectors()).catch(
          () => undefined,
        );
      }
    }, 180);
    return () => {
      cancelled = true;
      window.clearTimeout(warmTimer);
    };
  }, [agentId, isGroup, loadContext, loadModelSummary]);

  useEffect(() => {
    if (!agentId || isGroup) {
      setUsageReport(null);
      setUsageLoading(false);
      return;
    }
    const key = detailCacheKeys.usageReport(agentId, usageRange);
    const cached = getBotDetailCacheValue<UsageReportResponse | null>(key);
    if (cached !== undefined) {
      setUsageReport(cached);
      setUsageLoading(false);
    } else {
      setUsageLoading(true);
    }
    let cancelled = false;
    const usageTimer = window.setTimeout(() => {
      if (cancelled) return;
      void fetchWithSwr(key, () => api.getUsageReport({ range: usageRange, agent: agentId, limit: 200 }))
        .then((res) => {
          if (!cancelled) setUsageReport(res);
        })
        .catch(() => {
          if (!cancelled && cached === undefined) setUsageReport(null);
        })
        .finally(() => {
          if (!cancelled) setUsageLoading(false);
        });
    }, 150);
    return () => {
      cancelled = true;
      window.clearTimeout(usageTimer);
    };
  }, [agentId, isGroup, usageRange]);

  const liveRefreshRef = useRef<{
    agentId: string | null;
    wasRunning: boolean;
    lastActivityAtMs: number;
    entryCount: number;
  }>({ agentId: null, wasRunning: false, lastActivityAtMs: 0, entryCount: 0 });
  const pendingLiveRefreshRef = useRef(false);

  useEffect(() => {
    if (!agentId || isGroup) {
      liveRefreshRef.current = { agentId: null, wasRunning: false, lastActivityAtMs: 0, entryCount: 0 };
      pendingLiveRefreshRef.current = false;
      return;
    }
    const isRunning = Boolean(agent?.isRunning);
    const lastActivity = Number(agent?.lastActivityAtMs ?? 0);
    const prev = liveRefreshRef.current;
    if (prev.agentId !== agentId) {
      liveRefreshRef.current = {
        agentId,
        wasRunning: isRunning,
        lastActivityAtMs: lastActivity,
        entryCount: chatEntriesCount,
      };
      pendingLiveRefreshRef.current = false;
      return;
    }
    const finishedRun = prev.wasRunning && !isRunning;
    const advancedActivity = lastActivity > prev.lastActivityAtMs;
    const grewEntries = chatEntriesCount > prev.entryCount;
    liveRefreshRef.current = {
      agentId,
      wasRunning: isRunning,
      lastActivityAtMs: Math.max(prev.lastActivityAtMs, lastActivity),
      entryCount: Math.max(prev.entryCount, chatEntriesCount),
    };
    const shouldRefresh = finishedRun || advancedActivity || grewEntries || pendingLiveRefreshRef.current;
    if (!shouldRefresh) return;
    if (!isVisible) {
      pendingLiveRefreshRef.current = true;
      return;
    }
    pendingLiveRefreshRef.current = false;

    let cancelled = false;
    const timer = window.setTimeout(() => {
      if (cancelled) return;
      loadContext(true);
      const key = detailCacheKeys.usageReport(agentId, usageRange);
      void fetchWithSwr(
        key,
        () => api.getUsageReport({ range: usageRange, agent: agentId, limit: 200 }),
        { force: true },
      )
        .then((res) => {
          if (!cancelled) setUsageReport(res);
        })
        .catch(() => undefined);
    }, 250);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [agentId, isGroup, isVisible, agent?.isRunning, agent?.lastActivityAtMs, chatEntriesCount, usageRange, loadContext]);

  useEffect(() => {
    if (!agentId) return;
    if (tab === 'skills') {
      const key = detailCacheKeys.workflows(agentId);
      const cached = getBotDetailCacheValue<WorkflowSummary[]>(key);
      if (cached !== undefined) setWorkflows(cached);
      void fetchWithSwr(key, () => api.getAgentWorkflows(agentId))
        .then(setWorkflows)
        .catch(() => {
          if (cached === undefined) setWorkflows([]);
        });
    } else if (tab === 'notifications') {
      const key = detailCacheKeys.proactiveCfg(agentId);
      const cached = getBotDetailCacheValue<Record<string, unknown>>(key);
      if (cached !== undefined) setProactiveCfg(cached);
      void fetchWithSwr(key, () =>
        api.getBotProactive(agentId).then((res) => {
          const cfg = (res as { config?: Record<string, unknown> }).config ?? res;
          return cfg && typeof cfg === 'object' ? (cfg as Record<string, unknown>) : {};
        }),
      )
        .then(setProactiveCfg)
        .catch(() => {
          if (cached === undefined) setProactiveCfg({});
        });
    }
  }, [agentId, tab]);

  const normalizedTab: RightPanelTab =
    tab === 'library'
      ? 'files'
      : tab === 'context'
        ? 'memory'
        : tab === 'browser' || tab === 'canvas'
          ? 'computer'
          : tab;
  const isSubTabActive = normalizedTab !== 'detail';
  const activeViewKey = isSubTabActive
    ? `tab:${normalizedTab}`
    : localSubView
      ? `sub:${localSubView}`
      : 'overview';

  useLayoutEffect(() => {
    const el = scrollContainerRef.current;
    if (!el || !agentId) return;
    const saved = getDetailScrollTop(agentId, activeViewKey);
    el.scrollTop = saved;
    const raf = requestAnimationFrame(() => {
      if (scrollContainerRef.current) {
        scrollContainerRef.current.scrollTop = saved;
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [agentId, activeViewKey]);

  if (!agent) return null;

  const members = agent.isGroup
    ? agents.filter((a) => (agent.memberIds ?? []).includes(a.id))
    : [];

  const currentAvatarStyle = resolveCanonicalStyle(
    (agent as { avatarStyle?: string }).avatarStyle,
  );

  const currentAvatarShape = (agent as { avatarShape?: string }).avatarShape ?? 'blob';
  const currentAvatarColor =
    (agent as { avatarColor?: string }).avatarColor ?? CANONICAL_AVATAR_SWATCHES[8] ?? '#2563EB';
  const currentAvatarVersion = (agent as { avatarVersion?: string | number | null }).avatarVersion;
  const hasCustomAvatarImage = Boolean(
    agent.avatarUrl ||
      agent.avatarDataUrl ||
      (currentAvatarVersion != null &&
        String(currentAvatarVersion).trim() !== '' &&
        String(currentAvatarVersion).trim() !== '0'),
  );
  const avatarBusy = avatarUploading || avatarGenerating;

  const handleStyleChange = async (styleId: BotAvatarStyleId) => {
    // Optimistically update in roster store
    upsertAgent({ ...agent, avatarStyle: styleId } as typeof agent);
    try {
      const updated = await api.setAgentAvatarStyle(agent.id, styleId);
      upsertAgent({ ...updated, avatarStyle: styleId } as typeof agent);
      pushToast(bi('外观样式已更新', 'Appearance style updated', lang), 'success');
    } catch {
      // Keep local preview if older host endpoint is unavailable
    }
  };

  const handleShapeChange = async (shapeId: string) => {
    upsertAgent({ ...agent, avatarShape: shapeId } as typeof agent);
    try {
      const updated = await api.updateAgent(agent.id, { avatarShape: shapeId });
      upsertAgent({ ...updated, avatarShape: shapeId } as typeof agent);
      pushToast(bi('头像轮廓已更新', 'Avatar shape updated', lang), 'success');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : bi('更新失败', 'Update failed', lang), 'danger');
    }
  };

  const handleColorChange = async (colorHex: string) => {
    upsertAgent({ ...agent, avatarColor: colorHex } as typeof agent);
    try {
      const updated = await api.updateAgent(agent.id, { avatarColor: colorHex });
      upsertAgent({ ...updated, avatarColor: colorHex } as typeof agent);
      pushToast(bi('头像配色已更新', 'Avatar color updated', lang), 'success');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : bi('更新失败', 'Update failed', lang), 'danger');
    }
  };

  const resizeDataUrlToAvatarPng = (
    dataUrl: string,
    targetSize = 256,
  ): Promise<{ dataUrl: string; base64: string }> =>
    new Promise((resolve) => {
      const fallback = () => {
        const b64 = dataUrl.includes(',') ? (dataUrl.split(',')[1] ?? '') : dataUrl;
        resolve({ dataUrl, base64: b64 });
      };
      if (typeof Image === 'undefined' || typeof document === 'undefined') {
        fallback();
        return;
      }
      const img = new Image();
      let settled = false;
      const done = (res: { dataUrl: string; base64: string }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(res);
      };
      const timer = setTimeout(() => {
        const b64 = dataUrl.includes(',') ? (dataUrl.split(',')[1] ?? '') : dataUrl;
        done({ dataUrl, base64: b64 });
      }, 1000);
      img.onload = () => {
        try {
          const canvas = document.createElement('canvas');
          canvas.width = targetSize;
          canvas.height = targetSize;
          const ctx = canvas.getContext('2d');
          if (!ctx) {
            const b64 = dataUrl.includes(',') ? (dataUrl.split(',')[1] ?? '') : dataUrl;
            done({ dataUrl, base64: b64 });
            return;
          }
          const side = Math.min(img.naturalWidth || targetSize, img.naturalHeight || targetSize);
          const sx = Math.max(0, Math.round(((img.naturalWidth || side) - side) / 2));
          const sy = Math.max(0, Math.round(((img.naturalHeight || side) - side) / 2));
          ctx.drawImage(img, sx, sy, side, side, 0, 0, targetSize, targetSize);
          const compressedUrl = canvas.toDataURL('image/png');
          const b64 = compressedUrl.split(',')[1] ?? '';
          done({ dataUrl: compressedUrl, base64: b64 });
        } catch {
          const b64 = dataUrl.includes(',') ? (dataUrl.split(',')[1] ?? '') : dataUrl;
          done({ dataUrl, base64: b64 });
        }
      };
      img.onerror = () => {
        const b64 = dataUrl.includes(',') ? (dataUrl.split(',')[1] ?? '') : dataUrl;
        done({ dataUrl, base64: b64 });
      };
      img.src = dataUrl;
    });

  const handleSaveCroppedAvatar = async (pngBase64: string) => {
    setAvatarUploading(true);
    const prevAgent = agent;
    const optimisticDataUrl = `data:image/png;base64,${pngBase64}`;
    const ver = String(Date.now());
    upsertAgent({
      ...agent,
      avatarDataUrl: optimisticDataUrl,
      avatarVersion: ver,
    } as typeof agent);
    try {
      const updated = await api.setAgentAvatarBytes(agent.id, pngBase64);
      upsertAgent({
        ...agent,
        ...updated,
        avatarDataUrl: updated.avatarDataUrl || optimisticDataUrl,
        avatarVersion: (updated as { avatarVersion?: string | number | null }).avatarVersion ?? ver,
      } as typeof agent);
      setGeneratedPreview(null);
      setCropperOpen(false);
      setCropFile(null);
      setCropInitialSrc(null);
      setAvatarModalOpen(false);
      pushToast(bi('头像已更新', 'Avatar updated', lang), 'success');
    } catch (err) {
      upsertAgent(prevAgent);
      pushToast(err instanceof Error ? err.message : bi('上传头像失败', 'Avatar upload failed', lang), 'danger');
    } finally {
      setAvatarUploading(false);
    }
  };

  const handleOpenPhotoCropper = (file: File) => {
    setCropFile(file);
    setCropInitialSrc(null);
    setCropperOpen(true);
  };

  const handleClearCustomAvatar = async () => {
    setAvatarUploading(true);
    try {
      const updated = await api.setAgentAvatarBytes(agent.id, '');
      upsertAgent({
        ...agent,
        ...updated,
        avatarUrl: null,
        avatarDataUrl: null,
      });
      setGeneratedPreview(null);
      pushToast(bi('已恢复默认灵动头像', 'Restored default living avatar', lang), 'success');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : bi('清除头像失败', 'Clear avatar failed', lang), 'danger');
    } finally {
      setAvatarUploading(false);
    }
  };

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const voicePayload = !agent.isGroup
        ? {
            ...(editVoiceId ? { voiceId: editVoiceId } : {}),
            voiceSpeed: editVoiceSpeed,
          }
        : {};
      const updated = await api.updateAgent(agent.id, {
        name: editName.trim() || agent.name,
        title: editTitle.trim(),
        description: editDesc.trim(),
        ...voicePayload,
      });
      if (!agent.isGroup && (editVoiceId || editVoiceSpeed !== 1.0)) {
        await api
          .updateVoicePreference(agent.id, {
            ...(editVoiceId ? { voiceId: editVoiceId } : {}),
            speed: editVoiceSpeed,
          })
          .catch(() => undefined);
      }
      upsertAgent({
        ...updated,
        ...(!agent.isGroup
          ? {
              voiceId: editVoiceId || undefined,
              voiceSpeed: editVoiceSpeed,
              voice: { ...(editVoiceId ? { voiceId: editVoiceId } : {}), speed: editVoiceSpeed },
            }
          : {}),
      } as AgentSummary);
      setEditOpen(false);
      pushToast(bi('已保存', 'Saved', lang), 'success');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Save failed', 'danger');
    }
  };

  const handleGenerateAvatar = async () => {
    if (!avatarPrompt.trim()) return;
    setAvatarGenerating(true);
    try {
      const res = await api.generateAvatar(avatarPrompt.trim(), undefined, agent.id);
      const b64 = res.imageBase64 ?? (res.dataUrl ? res.dataUrl.split(',')[1] : undefined);
      if (b64) {
        setGeneratedPreview(res.dataUrl ?? `data:image/png;base64,${b64}`);
      }
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Avatar generation failed', 'danger');
    } finally {
      setAvatarGenerating(false);
    }
  };

  const handleApplyGeneratedAvatar = async () => {
    if (!generatedPreview || avatarUploading) return;
    setAvatarUploading(true);
    const prevAgent = agent;
    try {
      const resized = await resizeDataUrlToAvatarPng(generatedPreview, 256);
      const ver = String(Date.now());
      upsertAgent({
        ...agent,
        avatarDataUrl: resized.dataUrl,
        avatarVersion: ver,
      } as typeof agent);
      setGeneratedPreview(null);
      setAvatarModalOpen(false);
      const updated = await api.setAgentAvatarBytes(agent.id, resized.base64);
      upsertAgent({
        ...agent,
        ...updated,
        avatarDataUrl: updated.avatarDataUrl || resized.dataUrl,
        avatarVersion: (updated as { avatarVersion?: string | number | null }).avatarVersion ?? ver,
      } as typeof agent);
      pushToast(bi('AI 头像已应用', 'AI avatar applied', lang), 'success');
    } catch (err) {
      upsertAgent(prevAgent);
      pushToast(err instanceof Error ? err.message : 'Failed', 'danger');
    } finally {
      setAvatarUploading(false);
    }
  };

  const summaryProfiles: ModelSummaryProfile[] =
    modelSummary?.profiles ?? fallbackSummary?.profiles ?? [];
  const summaryDefaultProfileId =
    modelSummary?.defaultRoute?.profileId ?? fallbackSummary?.defaultProfileId ?? '';
  const summaryDefaultEffort: EffortLevel = (
    modelSummary?.defaultRoute?.effort ??
    fallbackSummary?.defaultEffort ??
    'default'
  ) as EffortLevel;
  const currentBotRoute =
    modelSummary?.botRoutes?.[agent.id] ?? fallbackSummary?.botRoutes?.[agent.id] ?? null;
  const botProfileId = currentBotRoute?.profileId ?? '';
  const botEffort: EffortLevel = (currentBotRoute?.effort ?? summaryDefaultEffort) as EffortLevel;
  const botFallbacks: RouteFallback[] = Array.isArray(currentBotRoute?.fallbacks)
    ? currentBotRoute.fallbacks
    : [];

  const activeProfile =
    summaryProfiles.find((p) => p.id === botProfileId) ??
    summaryProfiles.find((p) => p.id === summaryDefaultProfileId) ??
    null;

  const handleRouteChange = async (
    profileId: string,
    effortOverride?: EffortLevel,
    fallbacksOverride?: RouteFallback[],
  ) => {
    if (modelUpdating) return;
    setModelUpdating(true);
    try {
      const targetProf = profileId
        ? summaryProfiles.find((p) => p.id === profileId) ?? null
        : null;
      const nextEffort = effortOverride ?? botEffort;
      const compatibleEffort =
        targetProf?.efforts && targetProf.efforts.length > 0 && !targetProf.efforts.includes(nextEffort)
          ? 'default'
          : nextEffort;
      const nextFallbacks = profileId
        ? (fallbacksOverride ?? botFallbacks).slice(0, 12).map((fb, idx) => ({
            profileId: fb.profileId,
            effort: (fb.effort || 'default') as EffortLevel,
            order: idx,
          }))
        : undefined;
      const res = await switchBotModelRoute(agent.id, {
        profileId: profileId || null,
        ...(profileId ? { effort: compatibleEffort, fallbacks: nextFallbacks ?? [] } : {}),
      });
      if (fallbackSummary && !modelSummary) {
        setFallbackSummary((prev) => {
          if (!prev) return prev;
          const nextBotRoutes = { ...prev.botRoutes };
          if (res.route) {
            nextBotRoutes[agent.id] = res.route;
          } else if (!profileId) {
            delete nextBotRoutes[agent.id];
          } else {
            nextBotRoutes[agent.id] = {
              profileId,
              effort: compatibleEffort,
              fallbacks: nextFallbacks ?? [],
            };
          }
          return { ...prev, botRoutes: nextBotRoutes };
        });
      }
      const label = targetProf?.model || targetProf?.name || bi('默认路由', 'Default route', lang);
      pushToast(
        fallbacksOverride !== undefined
          ? bi('次选回退模型已更新', 'Fallback models updated', lang)
          : res.applied === 'next_turn'
            ? bi('模型路由已保存，下一轮生效', 'Model route saved — applied for next turn', lang)
            : bi(`模型已切换至 ${label}`, `Switched to ${label}`, lang),
        'success',
      );
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Update failed', 'danger');
    } finally {
      setModelUpdating(false);
    }
  };

  const handleGroupMemberToggle = async (memberId: string) => {
    const current = agent.memberIds ?? [];
    const exists = current.includes(memberId);
    if (!exists && current.length >= 6) {
      pushToast(bi('群聊最多 6 个成员', 'Max 6 members', lang), 'warning');
      return;
    }
    const next = exists ? current.filter((x) => x !== memberId) : [...current, memberId];
    if (next.length === 0) {
      pushToast(bi('群聊至少需要保留 1 个成员', 'Group requires at least 1 member', lang), 'warning');
      return;
    }
    try {
      const res = await api.setGroupMembers(agent.id, next);
      const updated = (res && 'agent' in res ? res.agent : res) as AgentSummary;
      upsertAgent(updated ?? { ...agent, memberIds: next });
      pushToast(
        exists
          ? bi('已移除群成员', 'Removed group member', lang)
          : bi('已添加群成员', 'Added group member', lang),
        'success',
      );
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Update failed', 'danger');
    }
  };

  const handleCompactContext = async (scope?: 'main' | 'workers' | 'all') => {
    setCompacting(true);
    setCompactMenuOpen(false);
    try {
      if (scope) {
        await api.compactContext(agent.id, true, scope, scope === 'all' ? true : undefined);
      } else {
        await api.compactContext(agent.id, true);
      }
      pushToast(
        scope === 'workers'
          ? bi('全部子线程已压缩', 'All workers compacted', lang)
          : scope === 'all'
            ? bi('主线程已压缩并清理空闲子线程', 'Main compacted and idle workers reset', lang)
            : bi('上下文已压缩', 'Context compacted', lang),
        'success',
      );
      if (scope === 'all') {
        setSelectedWorkerId(null);
      }
      invalidateBotDetailCacheKey(detailCacheKeys.contextDetail(agent.id));
      loadContext(true, scope === 'all' ? null : selectedWorkerId);
    } catch (err) {
      pushToast(err instanceof Error ? err.message : bi('压缩失败', 'Compact failed', lang), 'danger');
    } finally {
      setCompacting(false);
    }
  };

  const handleSlimContext = async () => {
    setSlimming(true);
    try {
      const res = await api.slimContext(agent.id);
      const saved = Number(res?.savedTokens ?? 0);
      const slimmed = Boolean(res?.slimmed);
      pushToast(
        slimmed
          ? bi(`已瘦身旧工具上下文（节省 ${formatTokenShort(saved)} tokens）`, `Slimmed tool history (saved ${formatTokenShort(saved)} tokens)`, lang)
          : bi('当前上下文已足够精简，无需拆分', 'Context is already slim', lang),
        'success',
      );
      invalidateBotDetailCacheKey(detailCacheKeys.contextDetail(agent.id));
      loadContext(true);
    } catch (err) {
      pushToast(err instanceof Error ? err.message : bi('瘦身失败', 'Slim failed', lang), 'danger');
    } finally {
      setSlimming(false);
    }
  };

  const handleCompactWorker = async (subagentId: string) => {
    setBusyWorkerId(subagentId);
    try {
      const res = await api.compactWorkerContext(agent.id, subagentId);
      pushToast(
        res?.compacted
          ? bi('子线程上下文已压缩', 'Worker context compacted', lang)
          : bi('子线程消息较短，无需压缩', 'Worker history is too short to compact', lang),
        'success',
      );
      invalidateBotDetailCacheKey(detailCacheKeys.contextDetail(agent.id));
      loadContext(true);
    } catch (err) {
      pushToast(err instanceof Error ? err.message : bi('子线程压缩失败', 'Worker compact failed', lang), 'danger');
    } finally {
      setBusyWorkerId(null);
    }
  };

  const handleResetWorker = async (subagentId: string) => {
    setBusyWorkerId(subagentId);
    try {
      await api.resetWorkerContext(agent.id, subagentId);
      pushToast(bi('子线程上下文已重置', 'Worker context reset', lang), 'success');
      invalidateBotDetailCacheKey(detailCacheKeys.contextDetail(agent.id));
      loadContext(true);
    } catch (err) {
      pushToast(err instanceof Error ? err.message : bi('重置失败', 'Reset failed', lang), 'danger');
    } finally {
      setBusyWorkerId(null);
    }
  };

  const activeSubTitle = isSubTabActive
    ? normalizedTab === 'files'
      ? bi('文件', 'Files', lang)
      : normalizedTab === 'skills'
        ? bi('技能', 'Skills', lang)
        : normalizedTab === 'memory'
          ? bi('记忆', 'Memory', lang)
          : normalizedTab === 'routines'
            ? bi('例行任务', 'Routines', lang)
            : normalizedTab === 'tools'
              ? bi('工具与权限', 'Tools & Permissions', lang)
              : normalizedTab === 'notifications'
                ? bi('通知', 'Notifications', lang)
                : bi('电脑', 'Computer', lang)
    : localSubView === 'model'
      ? bi('模型', 'Model', lang)
      : localSubView === 'usage'
        ? bi('用量', 'Usage', lang)
        : localSubView === 'context'
          ? bi('上下文窗口', 'Context Window', lang)
          : localSubView === 'persona'
            ? bi('简介与人设', 'Bio & Persona', lang)
            : null;

  const inSubView = Boolean(activeSubTitle);

  const handleHeaderBack = () => {
    if (inSubView) {
      setLocalSubView(null);
      setTab('detail');
      return;
    }
    if (isCompact) {
      setMobileView('chat');
    } else {
      setRightPanelOpen(false);
    }
  };

  const activeModelSummary = botProfileId
    ? activeProfile
      ? `${activeProfile.name} (${activeProfile.model})${activeProfile.authType === 'oauth' ? ' · OAuth' : ''}`
      : bi('自定义路由', 'Custom route', lang)
    : activeProfile
      ? `${bi('默认', 'Default', lang)} · ${activeProfile.name}${activeProfile.authType === 'oauth' ? ' · OAuth' : ''}`
      : bi('跟随默认路由', 'Follow default route', lang);

  const agentUsageItem = usageReport?.dimensions?.agent?.find((d) => d.key === agent.id);
  const usageTotalTokens =
    agentUsageItem?.total ??
    (usageReport?.filters?.agent === agent.id ? usageReport?.totals?.total ?? 0 : 0);
  const usageTotalRequests =
    agentUsageItem?.requests ??
    (usageReport?.filters?.agent === agent.id ? usageReport?.totals?.requests ?? 0 : 0);
  const usageInputTokens =
    (usageReport?.filters?.agent === agent.id ? usageReport?.totals?.input : agentUsageItem?.input) ?? 0;
  const usageOutputTokens =
    (usageReport?.filters?.agent === agent.id ? usageReport?.totals?.output : agentUsageItem?.output) ?? 0;
  const usageCachedTokens =
    (usageReport?.filters?.agent === agent.id ? usageReport?.totals?.cached : agentUsageItem?.cached) ?? 0;
  const usageReasoningTokens =
    (usageReport?.filters?.agent === agent.id ? usageReport?.totals?.reasoning : agentUsageItem?.reasoning) ?? 0;
  const usageSummaryText = usageLoading
    ? bi('加载中…', 'Loading…', lang)
    : usageTotalTokens > 0
      ? usageRange === 'today'
        ? bi(`今日 ${formatTokenShort(usageTotalTokens)} tokens · ${usageTotalRequests} 次`, `Today ${formatTokenShort(usageTotalTokens)} tok · ${usageTotalRequests} reqs`, lang)
        : `${formatTokenShort(usageTotalTokens)} tokens`
      : usageRange === 'today'
        ? bi('今日暂无用量', 'No usage today', lang)
        : bi('暂无用量', 'No usage yet', lang);

  const ctxUsed = contextDetail?.usedTokens ?? 0;
  const ctxTotal = Math.max(1, contextDetail?.contextWindowTokens ?? 128000);
  const ctxPct = contextDetail ? Math.min(100, Math.round((ctxUsed / ctxTotal) * 100)) : 0;

  const drillDownItems: Array<{
    id: Exclude<RightPanelTab, 'detail' | 'library' | 'context' | 'browser' | 'canvas'>;
    label: string;
    icon: React.ReactNode;
  }> = [
    ...(!agent.isGroup
      ? [
          {
            id: 'computer' as const,
            label: bi('电脑', 'Computer', lang),
            icon: <Monitor className="w-4 h-4 text-[var(--rok-text-secondary)]" />,
          },
        ]
      : []),
    { id: 'files', label: bi('文件', 'Files', lang), icon: <FolderOpen className="w-4 h-4 text-[var(--rok-text-secondary)]" /> },
    { id: 'skills', label: bi('技能', 'Skills', lang), icon: <Wand2 className="w-4 h-4 text-[var(--rok-text-secondary)]" /> },
    { id: 'memory', label: bi('记忆', 'Memory', lang), icon: <Brain className="w-4 h-4 text-[var(--rok-text-secondary)]" /> },
    { id: 'routines', label: bi('例行任务', 'Routines', lang), icon: <Clock className="w-4 h-4 text-[var(--rok-text-secondary)]" /> },
    { id: 'tools', label: bi('工具与权限', 'Tools & Permissions', lang), icon: <Wrench className="w-4 h-4 text-[var(--rok-text-secondary)]" /> },
    { id: 'notifications', label: bi('通知', 'Notifications', lang), icon: <Bell className="w-4 h-4 text-[var(--rok-text-secondary)]" /> },
  ];

  return (
    <aside
      data-testid="bot-detail-panel"
      className="h-full flex flex-col bg-[var(--rok-bg-chrome)] overflow-hidden"
    >
      {/* Top bar matching 48px chat header height */}
      <div
        className={`h-[48px] ${
          isCompact && isMacDesktopFrameless() ? 'pl-[78px]' : 'pl-3.5'
        } flex items-center justify-between shrink-0 ${
          getDesktopBridge() ? 'rok-titlebar-drag' : ''
        } ${isWindowsDesktopOverlay() ? 'pr-[148px]' : 'pr-3.5'}`}
      >
        <div className="flex items-center gap-1.5 min-w-0">
          {(isCompact || inSubView) && (
            <button
              type="button"
              data-testid={inSubView ? 'detail-subview-back-btn' : 'detail-back-btn'}
              onClick={handleHeaderBack}
              className="w-7 h-7 rounded-full flex items-center justify-center text-[var(--rok-text-primary)] hover:bg-[var(--rok-bg-surface-2)] cursor-pointer transition shrink-0"
              aria-label={bi('返回', 'Back', lang)}
            >
              <ChevronLeft className="w-[18px] h-[18px]" />
            </button>
          )}
          <span className="font-semibold text-[14.5px] truncate">
            {activeSubTitle ??
              (agent.isGroup ? bi('群组详情', 'Group Detail', lang) : bi('Bot 详情', 'Bot Detail', lang))}
          </span>
        </div>

        <div className="flex items-center gap-1 shrink-0 rok-titlebar-no-drag">
          {!isCompact && (
            <button
              type="button"
              data-testid="detail-close-btn"
              onClick={() => setRightPanelOpen(false)}
              className="w-7 h-7 rounded-full flex items-center justify-center text-[var(--rok-text-muted)] hover:text-[var(--rok-text-primary)] hover:bg-[var(--rok-bg-surface-2)] cursor-pointer transition"
              aria-label={bi('收起面板', 'Close panel', lang)}
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>
      </div>

      <div
        ref={scrollContainerRef}
        onScroll={(e) => {
          setDetailScrollTop(agentId, activeViewKey, e.currentTarget.scrollTop);
        }}
        className="flex-1 overflow-y-auto rok-no-scrollbar px-4 pb-6 pt-1 space-y-4"
      >
        {!inSubView && (
          <>
            {/* Centered Hero: 80px Living Avatar (tap -> Avatar Studio) + Name + [✏️ 编辑] pill */}
            <div className="flex flex-col items-center text-center pt-1 pb-1">
              <button
                type="button"
                data-testid="detail-avatar-studio-btn"
                onClick={() => {
                  setStudioTab(agent.isGroup ? 'photo' : 'custom');
                  setAvatarModalOpen(true);
                }}
                aria-label={bi('更换头像', 'Change avatar', lang)}
                title={bi('点击更换头像', 'Click to edit avatar', lang)}
                className="relative group cursor-pointer rounded-full focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--rok-accent)]"
              >
                <RokBotLivingAvatar
                  id={agent.id}
                  name={agent.name}
                  avatarStyle={currentAvatarStyle}
                  avatarShape={(agent as { avatarShape?: string }).avatarShape}
                  avatarColor={(agent as { avatarColor?: string }).avatarColor}
                  avatarUrl={agent.avatarUrl}
                  avatarDataUrl={agent.avatarDataUrl}
                  avatarVersion={currentAvatarVersion}
                  isGroup={agent.isGroup}
                  memberAgents={members}
                  size={80}
                />
                {avatarBusy && (
                  <span
                    data-testid="detail-avatar-loading"
                    className="absolute inset-0 rounded-full bg-black/45 flex items-center justify-center"
                  >
                    <Loader2 className="w-6 h-6 text-white animate-spin" />
                  </span>
                )}
                <span
                  data-testid="detail-avatar-camera-badge"
                  className="absolute -bottom-0.5 -right-0.5 w-6 h-6 rounded-full bg-[var(--rok-bg-card)] border border-[var(--rok-border)] shadow-xs flex items-center justify-center text-[var(--rok-text-primary)] opacity-90 group-hover:opacity-100 group-hover:scale-105 transition"
                >
                  <Camera className="w-3 h-3" />
                </span>
              </button>
              <h2 className="text-[20px] font-bold tracking-tight mt-2.5 text-[var(--rok-text-primary)]">
                {agent.name}
              </h2>
              {agent.title && (
                <p className="text-[12.5px] text-[var(--rok-text-secondary)] mt-0.5">{agent.title}</p>
              )}
              <button
                type="button"
                data-testid="detail-edit-btn"
                onClick={() => setEditOpen(true)}
                className="mt-2.5 h-8 px-3.5 rounded-full border border-[var(--rok-border)] bg-[var(--rok-bg-card)] hover:bg-[var(--rok-bg-surface-2)] text-[12.5px] font-medium inline-flex items-center gap-1.5 cursor-pointer transition"
              >
                <Pencil className="w-3 h-3" />
                <span>{bi('编辑', 'Edit', lang)}</span>
              </button>
            </div>

            {/* 2. 群成员 (n/6) */}
            <section className="space-y-1.5">
              <div className="px-0.5 flex items-center justify-between text-[12px] font-medium text-[var(--rok-text-muted)]">
                <span>{bi('群成员', 'Group Members', lang)}</span>
                <span className="tabular-nums">{agent.isGroup ? members.length : 0}/6</span>
              </div>
              <div className="rounded-[14px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] divide-y divide-[var(--rok-border-subtle)] overflow-hidden">
                {agent.isGroup && members.length > 0 && (
                  <div className="px-3.5 py-2.5 flex flex-wrap gap-1.5">
                    {members.map((m) => (
                      <div
                        key={m.id}
                        className="inline-flex items-center gap-1.5 pl-1 pr-2.5 py-1 rounded-full bg-[var(--rok-bg-surface-2)] text-[12.5px] font-medium"
                      >
                        <RokBotLivingAvatar
                          id={m.id}
                          name={m.name}
                          avatarStyle={(m as { avatarStyle?: string }).avatarStyle}
                          avatarShape={(m as { avatarShape?: string }).avatarShape}
                          avatarColor={(m as { avatarColor?: string }).avatarColor}
                          avatarUrl={m.avatarUrl}
                          avatarDataUrl={m.avatarDataUrl}
                          avatarVersion={(m as { avatarVersion?: string | number | null }).avatarVersion}
                          size={20}
                        />
                        <span className="truncate max-w-[110px]">{m.name}</span>
                      </div>
                    ))}
                  </div>
                )}

                <button
                  type="button"
                  data-testid="detail-add-member-btn"
                  onClick={() => {
                    if (agent.isGroup) {
                      setMemberAddOpen((o) => !o);
                    } else {
                      setNewGroupOpen(true);
                    }
                  }}
                  className="w-full px-3.5 py-2.5 flex items-center justify-between text-[13.5px] font-medium text-[var(--rok-text-primary)] hover:bg-[var(--rok-bg-surface-2)]/50 cursor-pointer transition text-left"
                >
                  <span className="inline-flex items-center gap-2">
                    <Plus className="w-4 h-4 text-[var(--rok-text-secondary)]" />
                    <span>
                      {agent.isGroup && memberAddOpen
                        ? bi('完成管理', 'Done', lang)
                        : bi('添加 Bot', 'Add Bot', lang)}
                    </span>
                  </span>
                </button>

                {agent.isGroup && memberAddOpen && (
                  <div
                    data-testid="group-member-manager"
                    className="px-3.5 py-2.5 space-y-1.5 max-h-44 overflow-y-auto bg-[var(--rok-bg-surface-2)]/25"
                  >
                    {agents
                      .filter((a) => !a.isGroup)
                      .map((candidate) => {
                        const checked = (agent.memberIds ?? []).includes(candidate.id);
                        return (
                          <div
                            key={candidate.id}
                            className="flex items-center justify-between gap-2 text-[13px] py-1"
                          >
                            <div className="flex items-center gap-2 min-w-0">
                              <RokBotLivingAvatar
                                id={candidate.id}
                                name={candidate.name}
                                avatarStyle={(candidate as { avatarStyle?: string }).avatarStyle}
                                avatarShape={(candidate as { avatarShape?: string }).avatarShape}
                                avatarColor={(candidate as { avatarColor?: string }).avatarColor}
                                avatarUrl={candidate.avatarUrl}
                                avatarDataUrl={candidate.avatarDataUrl}
                                avatarVersion={(candidate as { avatarVersion?: string | number | null }).avatarVersion}
                                size={24}
                              />
                              <span className="truncate">{candidate.name}</span>
                            </div>
                            <RokBotSwitch
                              size="sm"
                              testId={`group-member-toggle-${candidate.id}`}
                              checked={checked}
                              onChange={() => void handleGroupMemberToggle(candidate.id)}
                            />
                          </div>
                        );
                      })}
                  </div>
                )}
              </div>
            </section>

            {/* 3. 模型与状态 */}
            {!agent.isGroup && (
              <section className="space-y-1.5">
                <div className="px-0.5 text-[12px] font-medium text-[var(--rok-text-muted)]">
                  {bi('模型与状态', 'Model & Status', lang)}
                </div>
                <div className="rounded-[14px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] divide-y divide-[var(--rok-border-subtle)] overflow-hidden">
                  <button
                    type="button"
                    data-testid="detail-nav-model"
                    onClick={() => setLocalSubView('model')}
                    className="w-full px-3.5 py-2.5 flex items-center justify-between gap-2.5 hover:bg-[var(--rok-bg-surface-2)]/50 cursor-pointer transition text-left"
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <Cpu className="w-4 h-4 text-[var(--rok-text-secondary)] shrink-0" />
                      <div className="min-w-0">
                        <div className="text-[11.5px] text-[var(--rok-text-muted)] leading-tight">
                          {bi('模型', 'Model', lang)}
                        </div>
                        <div className="text-[13.5px] font-medium text-[var(--rok-text-primary)] truncate mt-0.5">
                          {activeModelSummary}
                        </div>
                      </div>
                    </div>
                    <ChevronRight className="w-4 h-4 text-[var(--rok-text-muted)] shrink-0" />
                  </button>

                  <button
                    type="button"
                    data-testid="detail-nav-usage"
                    onClick={() => setLocalSubView('usage')}
                    className="w-full px-3.5 py-2.5 flex items-center justify-between gap-2.5 hover:bg-[var(--rok-bg-surface-2)]/50 cursor-pointer transition text-left"
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <LineChart className="w-4 h-4 text-[var(--rok-text-secondary)] shrink-0" />
                      <div className="min-w-0">
                        <div className="text-[11.5px] text-[var(--rok-text-muted)] leading-tight">
                          {bi('用量', 'Usage', lang)}
                        </div>
                        <div className="text-[13.5px] font-medium text-[var(--rok-text-primary)] truncate mt-0.5">
                          {usageSummaryText}
                        </div>
                      </div>
                    </div>
                    <ChevronRight className="w-4 h-4 text-[var(--rok-text-muted)] shrink-0" />
                  </button>
                </div>
              </section>
            )}

            {/* 4. 上下文窗口 (clickable -> detailed context inspector) + compact button */}
            {!agent.isGroup && (
              <section className="space-y-2">
                <div className="px-0.5 flex items-center justify-between text-[12px] font-medium text-[var(--rok-text-muted)]">
                  <span>{bi('上下文窗口', 'Context Window', lang)}</span>
                  <button
                    type="button"
                    data-testid="detail-compact-context-btn"
                    disabled={compacting}
                    onClick={() => void handleCompactContext()}
                    className="h-6 px-2.5 rounded-full border border-[var(--rok-border)] bg-[var(--rok-bg-card)] text-[var(--rok-text-primary)] text-[11px] font-medium hover:bg-[var(--rok-bg-surface-2)] disabled:opacity-50 cursor-pointer transition"
                  >
                    {compacting
                      ? bi('压缩中…', 'Compacting…', lang)
                      : bi('压缩', 'Compact', lang)}
                  </button>
                </div>
                <button
                  type="button"
                  data-testid="detail-nav-context"
                  onClick={() => setLocalSubView('context')}
                  className="w-full rounded-[14px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] hover:bg-[var(--rok-bg-surface-2)]/50 p-3.5 space-y-2.5 text-left cursor-pointer transition"
                >
                  <div className="flex items-center justify-between gap-2 text-[12.5px]">
                    <span
                      className="text-[var(--rok-text-muted)] tabular-nums truncate"
                      title={contextDetail ? `${ctxUsed.toLocaleString()} / ${ctxTotal.toLocaleString()} tokens` : undefined}
                    >
                      {contextLoading ? (
                        bi('加载中…', 'Loading…', lang)
                      ) : contextDetail ? (
                        <>
                          <span className="font-semibold text-[var(--rok-text-primary)]">
                            {formatTokenShort(ctxUsed)}
                          </span>
                          <span>{` / ${formatTokenShort(ctxTotal)} tokens`}</span>
                        </>
                      ) : (
                        bi('未统计', 'Unavailable', lang)
                      )}
                    </span>
                    <span className="inline-flex items-center gap-1 font-mono text-[12px] text-[var(--rok-text-muted)] shrink-0">
                      <span>{contextDetail ? `${ctxPct}%` : '—'}</span>
                      <ChevronRight className="w-4 h-4 text-[var(--rok-text-muted)]" />
                    </span>
                  </div>
                  <div
                    data-testid="detail-context-track"
                    className="h-2 rounded-full bg-[var(--rok-bg-surface-2)] overflow-hidden"
                  >
                    {(() => {
                      const entries = normalizeContextBreakdown(contextDetail?.breakdown);
                      const workerList = contextDetail?.workers ?? [];
                      const agg = contextDetail?.aggregate;
                      const maxWorkerPct =
                        agg?.maxWorkerUsagePercent ??
                        (workerList.length > 0 ? Math.max(...workerList.map((w) => w.usagePercent)) : 0);
                      const overallPct = Math.max(ctxPct, maxWorkerPct);
                      const usedTrackPct =
                        ctxUsed > 0 ? Math.min(100, Math.max(1, (ctxUsed / Math.max(1, ctxTotal)) * 100)) : 0;
                      if (usedTrackPct <= 0) return null;
                      return (
                        <div
                          data-testid="detail-context-fill"
                          className="h-full rounded-full overflow-hidden flex gap-[1px] transition-all"
                          style={{ width: `${usedTrackPct}%` }}
                        >
                          {entries.length > 0 ? (
                            entries.map(([k, v], idx) => (
                              <div
                                key={k}
                                className="h-full min-w-[2px]"
                                style={{
                                  flex: `${Math.max(1, Number(v))} 1 0%`,
                                  backgroundColor:
                                    overallPct >= 90 && ctxPct < 90
                                      ? contextHealthColor(overallPct)
                                      : resolveContextCategoryStyle(k, idx).solid,
                                }}
                              />
                            ))
                          ) : (
                            <div
                              className="w-full h-full rounded-full"
                              style={{ backgroundColor: contextHealthColor(overallPct) }}
                            />
                          )}
                        </div>
                      );
                    })()}
                  </div>
                  {(() => {
                    const workerList = contextDetail?.workers ?? [];
                    const workerCount = contextDetail?.aggregate?.workerCount ?? workerList.length;
                    const maxWorkerPct =
                      contextDetail?.aggregate?.maxWorkerUsagePercent ??
                      (workerList.length > 0 ? Math.max(...workerList.map((w) => w.usagePercent)) : 0);
                    if (workerCount > 0) {
                      return (
                        <div
                          data-testid="detail-context-worker-badge"
                          className="flex items-center justify-between gap-2 text-[11px]"
                        >
                          <span
                            className="font-medium tabular-nums"
                            style={{ color: contextHealthColor(maxWorkerPct) }}
                          >
                            {bi(
                              `+${workerCount} 子线程 · 最高 ${maxWorkerPct}%`,
                              `+${workerCount} workers · max ${maxWorkerPct}%`,
                              lang,
                            )}
                          </span>
                          <span className="text-[var(--rok-text-muted)] shrink-0">
                            {bi('点击查看构成', 'Tap for breakdown', lang)}
                          </span>
                        </div>
                      );
                    }
                    if (contextDetail?.compaction?.entryCount !== undefined) {
                      return (
                        <div className="text-[11px] text-[var(--rok-text-muted)]">
                          {bi(
                            `共 ${contextDetail.compaction.entryCount} 条会话记录 · 点击查看构成`,
                            `${contextDetail.compaction.entryCount} entries · Tap for breakdown`,
                            lang,
                          )}
                        </div>
                      );
                    }
                    return null;
                  })()}
                </button>
              </section>
            )}

            {/* 5. Sub-page Drill-Down List (includes 简介与人设 >, 电脑 >, Webhook >) */}
            <section className="space-y-1.5">
              <div className="px-0.5 text-[12px] font-medium text-[var(--rok-text-muted)]">
                {bi('能力与设置', 'Workspace & Settings', lang)}
              </div>
              <div className="rounded-[14px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] divide-y divide-[var(--rok-border-subtle)] overflow-hidden">
                <button
                  type="button"
                  data-testid="detail-nav-persona"
                  onClick={() => setLocalSubView('persona')}
                  className="w-full px-3.5 py-2.5 flex items-center justify-between gap-2 text-[13.5px] font-medium text-[var(--rok-text-primary)] hover:bg-[var(--rok-bg-surface-2)]/50 cursor-pointer transition text-left"
                >
                  <span className="flex items-center gap-3 min-w-0">
                    <FileText className="w-4 h-4 text-[var(--rok-text-secondary)] shrink-0" />
                    <span className="min-w-0">
                      <span className="block">{bi('简介与人设', 'Bio & Persona', lang)}</span>
                      <span className="block text-[11.5px] font-normal text-[var(--rok-text-muted)] truncate max-w-[180px]">
                        {agent.description?.trim()
                          ? agent.description.replace(/[#*`>\-\n]+/g, ' ').trim().slice(0, 48)
                          : bi('未设置，点击编辑', 'Not set · tap to edit', lang)}
                      </span>
                    </span>
                  </span>
                  <ChevronRight className="w-4 h-4 text-[var(--rok-text-muted)] shrink-0" />
                </button>
                {drillDownItems.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    data-testid={`detail-tab-${item.id}`}
                    onClick={() => setTab(item.id)}
                    className="w-full px-3.5 py-2.5 flex items-center justify-between text-[13.5px] font-medium text-[var(--rok-text-primary)] hover:bg-[var(--rok-bg-surface-2)]/50 cursor-pointer transition text-left"
                  >
                    <span className="flex items-center gap-3">
                      {item.icon}
                      <span>{item.label}</span>
                    </span>
                    <ChevronRight className="w-4 h-4 text-[var(--rok-text-muted)] shrink-0" />
                  </button>
                ))}
              </div>
            </section>

            {/* 7. Footer Actions */}
            <section className="pt-1">
              <div className="rounded-[14px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] divide-y divide-[var(--rok-border-subtle)] overflow-hidden">
                <button
                  type="button"
                  data-testid="detail-duplicate-btn"
                  onClick={() =>
                    void api.duplicateAgent(agent.id).then(() => {
                      void loadAgents();
                      pushToast(bi('已复制 Bot', 'Bot duplicated', lang), 'success');
                    })
                  }
                  className="w-full px-3.5 py-2.5 flex items-center gap-3 text-[13.5px] font-medium hover:bg-[var(--rok-bg-surface-2)]/50 text-left cursor-pointer transition"
                >
                  <Copy className="w-4 h-4 text-[var(--rok-text-secondary)]" />
                  <span>{bi('复制 Bot', 'Duplicate', lang)}</span>
                </button>
                <button
                  type="button"
                  data-testid="detail-delete-btn"
                  onClick={() => void deleteAgents([agent.id])}
                  className="w-full px-3.5 py-2.5 flex items-center gap-3 text-[13.5px] font-medium text-[var(--rok-danger)] hover:bg-[var(--rok-danger)]/10 text-left cursor-pointer transition"
                >
                  <Trash2 className="w-4 h-4" />
                  <span>{bi('删除', 'Delete', lang)}</span>
                </button>
              </div>
            </section>
          </>
        )}

        {/* Drill-down: Model Routing ONLY (no appearance picker) */}
        {!isSubTabActive && localSubView === 'model' && (
          <div data-testid="detail-model-subview" className="space-y-3.5">
            <div className="p-3.5 rounded-[14px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] space-y-3">
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <label className="block text-[12.5px] font-semibold text-[var(--rok-text-secondary)]">
                    {bi('专属模型路由', 'Model Route', lang)}
                  </label>
                  {activeProfile?.authType && activeProfile.authType !== 'none' && (
                    <span className="px-2 py-0.5 rounded-full text-[10.5px] font-semibold bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)]">
                      {activeProfile.authType === 'oauth' ? 'OAuth' : 'API Key'}
                    </span>
                  )}
                </div>

                <HostModelPicker
                  profiles={summaryProfiles}
                  value={botProfileId}
                  defaultProfileId={summaryDefaultProfileId || null}
                  allowInherit
                  testId="detail-model-select"
                  title={bi('选择 Bot 模型', 'Select Bot model', lang)}
                  ariaLabel={bi('专属模型路由', 'Model Route', lang)}
                  inheritLabel={bi('沿用默认路由', 'Follow default route', lang)}
                  disabled={modelUpdating}
                  size="md"
                  lang={lang}
                  onChange={(val) => void handleRouteChange(val)}
                  className="w-full"
                />

                {activeProfile && (
                  <div className="px-3 py-2.5 rounded-[12px] bg-[var(--rok-bg-surface-2)]/55 border border-[var(--rok-border-subtle)] flex items-center gap-2.5 min-w-0">
                    <ModelBrandIcon
                      brandKey={resolveProfileBrandKey(activeProfile, { name: activeProfile.providerName })}
                      fallbackLabel={activeProfile.name}
                      size={20}
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span className="text-[13px] font-semibold text-[var(--rok-text-primary)] truncate">
                          {activeProfile.name}
                        </span>
                        <span className="px-1.5 py-[1px] rounded-[6px] text-[10px] font-medium bg-[#4F46E5]/10 text-[#4F46E5] dark:bg-[#818CF8]/22 dark:text-[#C7D2FE] shrink-0">
                          {!botProfileId
                            ? bi('默认', 'Default', lang)
                            : formatShortContext(activeProfile.contextWindowTokens) ?? bi('专属', 'Custom', lang)}
                        </span>
                      </div>
                      <div className="text-[11px] font-mono text-[var(--rok-text-muted)] truncate mt-0.5">
                        {activeProfile.providerName ? `${activeProfile.providerName} · ` : ''}
                        {activeProfile.model}
                      </div>
                    </div>
                  </div>
                )}
              </div>

              {(botProfileId || summaryDefaultProfileId) && (
                <div className="pt-3 border-t border-[var(--rok-border-subtle)] space-y-2">
                  <div className="text-[12px] font-medium text-[var(--rok-text-secondary)]">
                    {bi('推理强度', 'Reasoning Effort', lang)}
                  </div>
                  <div className="flex flex-nowrap items-center gap-1 p-1 rounded-[12px] bg-[var(--rok-bg-surface-2)] w-full overflow-x-auto rok-no-scrollbar">
                    {(
                      activeProfile?.efforts && activeProfile.efforts.length > 0
                        ? (activeProfile.efforts.includes('default')
                            ? activeProfile.efforts
                            : (['default', ...activeProfile.efforts] as EffortLevel[]))
                        : (['default', 'low', 'medium', 'high'] as EffortLevel[])
                    ).map((ef) => (
                      <button
                        key={ef}
                        type="button"
                        data-testid={`detail-model-effort-${ef}`}
                        disabled={modelUpdating}
                        onClick={() =>
                          void handleRouteChange(botProfileId || summaryDefaultProfileId, ef)
                        }
                        className={`flex-1 h-7 px-2.5 rounded-[9px] text-[11.5px] font-semibold whitespace-nowrap transition cursor-pointer ${
                          botEffort === ef
                            ? 'bg-[var(--rok-bg-card)] text-[var(--rok-text-primary)] shadow-xs'
                            : 'text-[var(--rok-text-muted)] hover:text-[var(--rok-text-primary)]'
                        }`}
                      >
                        {ef === 'default'
                          ? bi('默认', 'Default', lang)
                          : ef === 'auto'
                            ? bi('自动', 'Auto', lang)
                            : ef === 'none'
                              ? bi('关闭', 'Off', lang)
                              : ef === 'minimal'
                                ? bi('极简', 'Minimal', lang)
                                : ef === 'low'
                                  ? bi('低', 'Low', lang)
                                  : ef === 'medium'
                                    ? bi('中', 'Med', lang)
                                    : ef === 'high'
                                      ? bi('高', 'High', lang)
                                      : ef === 'xhigh'
                                        ? bi('极高', 'XHigh', lang)
                                        : ef === 'max'
                                          ? bi('最大', 'Max', lang)
                                          : ef === 'ultra'
                                            ? bi('超高', 'Ultra', lang)
                                            : ef === 'persistent'
                                              ? bi('持久', 'Persistent', lang)
                                              : ef}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {(botProfileId || summaryDefaultProfileId) && (
                <div className="pt-3 border-t border-[var(--rok-border-subtle)] space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span className="text-[12px] font-medium text-[var(--rok-text-secondary)]">
                        {bi('次选回退模型', 'Fallback Models', lang)}
                      </span>
                      <span className="px-1.5 py-[1px] rounded-full text-[10px] font-semibold bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-muted)]">
                        {botFallbacks.length}/12
                      </span>
                    </div>
                    <button
                      type="button"
                      data-testid="detail-bot-fb-add"
                      disabled={modelUpdating || botFallbacks.length >= 12 || summaryProfiles.length === 0}
                      onClick={() => {
                        const basePrimary = botProfileId || summaryDefaultProfileId || summaryProfiles[0]?.id || '';
                        if (!basePrimary) return;
                        const used = new Set([basePrimary, ...botFallbacks.map((f) => f.profileId)]);
                        const candidate =
                          summaryProfiles.find((p) => !used.has(p.id)) ??
                          summaryProfiles[1] ??
                          summaryProfiles[0];
                        if (!candidate) return;
                        const nextFbs: RouteFallback[] = [
                          ...botFallbacks,
                          { profileId: candidate.id, effort: 'default', order: botFallbacks.length },
                        ];
                        void handleRouteChange(basePrimary, botEffort, nextFbs);
                      }}
                      className="inline-flex items-center gap-1 h-6 px-2 rounded-[8px] border border-[var(--rok-border-subtle)] bg-[var(--rok-bg-surface-2)] hover:bg-[var(--rok-border)]/45 text-[11px] font-medium text-[var(--rok-text-primary)] cursor-pointer disabled:opacity-40"
                    >
                      <Plus className="w-3 h-3" />
                      {bi('添加', 'Add', lang)}
                    </button>
                  </div>

                  {botFallbacks.length === 0 ? (
                    <p className="text-[11px] text-[var(--rok-text-muted)] leading-relaxed">
                      {bi(
                        '主模型失败或无输出时，按顺序自动降级尝试次选回退模型（最多 12 个）。',
                        'When primary fails or outputs nothing, fallbacks run in order (up to 12).',
                        lang,
                      )}
                    </p>
                  ) : (
                    <div className="space-y-1.5">
                      {botFallbacks.map((fb, idx) => (
                        <div
                          key={`${fb.profileId}-${idx}`}
                          data-testid={`detail-bot-fb-row-${idx}`}
                          className="p-2 rounded-[11px] bg-[var(--rok-bg-surface-2)]/60 border border-[var(--rok-border-subtle)] space-y-1.5"
                        >
                          <div className="flex items-center gap-1.5 min-w-0">
                            <span className="w-5 h-5 rounded-[6px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] text-[10.5px] font-semibold text-[var(--rok-text-secondary)] flex items-center justify-center shrink-0">
                              {idx + 1}
                            </span>
                            <div className="min-w-0 flex-1">
                              <HostModelPicker
                                profiles={summaryProfiles}
                                value={fb.profileId}
                                allowInherit={false}
                                size="pill"
                                disabled={modelUpdating}
                                lang={lang}
                                title={bi(`次选模型 ${idx + 1}`, `Fallback ${idx + 1}`, lang)}
                                onChange={(val) => {
                                  if (!val) return;
                                  const nextFbs = botFallbacks.map((item, i) =>
                                    i === idx ? { ...item, profileId: val } : item,
                                  );
                                  void handleRouteChange(botProfileId || summaryDefaultProfileId, botEffort, nextFbs);
                                }}
                                className="w-full"
                              />
                            </div>
                          </div>
                          <div className="flex items-center justify-between gap-1.5 pl-6">
                            <select
                              aria-label={bi(`次选 ${idx + 1} 推理强度`, `Fallback ${idx + 1} effort`, lang)}
                              value={fb.effort || 'default'}
                              disabled={modelUpdating}
                              onChange={(e) => {
                                const nextFbs = botFallbacks.map((item, i) =>
                                  i === idx ? { ...item, effort: e.target.value as EffortLevel } : item,
                                );
                                void handleRouteChange(botProfileId || summaryDefaultProfileId, botEffort, nextFbs);
                              }}
                              className="h-6 px-2 rounded-[7px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] text-[11px] text-[var(--rok-text-secondary)]"
                            >
                              {(() => {
                                const fbProfile = summaryProfiles.find((p) => p.id === fb.profileId);
                                const raw =
                                  fbProfile?.efforts && fbProfile.efforts.length > 0
                                    ? fbProfile.efforts
                                    : ['low', 'medium', 'high'];
                                const choices: EffortLevel[] = ['default'];
                                for (const item of raw) {
                                  if (item && !choices.includes(item as EffortLevel)) {
                                    choices.push(item as EffortLevel);
                                  }
                                }
                                if (fb.effort && !choices.includes(fb.effort as EffortLevel)) {
                                  choices.push(fb.effort as EffortLevel);
                                }
                                return choices.map((ef) => (
                                  <option key={ef} value={ef}>
                                    {ef === 'default'
                                      ? bi('默认强度', 'Default', lang)
                                      : ef === 'auto'
                                        ? bi('自动', 'Auto', lang)
                                        : ef === 'none'
                                          ? bi('关闭', 'Off', lang)
                                          : ef === 'minimal'
                                            ? bi('极简', 'Minimal', lang)
                                            : ef === 'low'
                                              ? bi('低', 'Low', lang)
                                              : ef === 'medium'
                                                ? bi('中', 'Med', lang)
                                                : ef === 'high'
                                                  ? bi('高', 'High', lang)
                                                  : ef === 'xhigh'
                                                    ? bi('极高', 'XHigh', lang)
                                                    : ef === 'max'
                                                      ? bi('最大', 'Max', lang)
                                                      : ef === 'ultra'
                                                        ? bi('超高', 'Ultra', lang)
                                                        : ef === 'persistent'
                                                          ? bi('持久', 'Persistent', lang)
                                                          : ef}
                                  </option>
                                ));
                              })()}
                            </select>
                            <div className="flex items-center gap-0.5 shrink-0">
                              <button
                                type="button"
                                disabled={modelUpdating || idx === 0}
                                title={bi('上移', 'Move up', lang)}
                                onClick={() => {
                                  const nextFbs = [...botFallbacks];
                                  [nextFbs[idx - 1], nextFbs[idx]] = [nextFbs[idx]!, nextFbs[idx - 1]!];
                                  void handleRouteChange(botProfileId || summaryDefaultProfileId, botEffort, nextFbs);
                                }}
                                className="w-6 h-6 rounded-[6px] flex items-center justify-center text-[var(--rok-text-muted)] hover:text-[var(--rok-text-primary)] hover:bg-[var(--rok-bg-card)] cursor-pointer disabled:opacity-30"
                              >
                                <ChevronUp className="w-3.5 h-3.5" />
                              </button>
                              <button
                                type="button"
                                disabled={modelUpdating || idx >= botFallbacks.length - 1}
                                title={bi('下移', 'Move down', lang)}
                                onClick={() => {
                                  const nextFbs = [...botFallbacks];
                                  [nextFbs[idx + 1], nextFbs[idx]] = [nextFbs[idx]!, nextFbs[idx + 1]!];
                                  void handleRouteChange(botProfileId || summaryDefaultProfileId, botEffort, nextFbs);
                                }}
                                className="w-6 h-6 rounded-[6px] flex items-center justify-center text-[var(--rok-text-muted)] hover:text-[var(--rok-text-primary)] hover:bg-[var(--rok-bg-card)] cursor-pointer disabled:opacity-30"
                              >
                                <ChevronDown className="w-3.5 h-3.5" />
                              </button>
                              <button
                                type="button"
                                disabled={modelUpdating}
                                title={bi('移除', 'Remove', lang)}
                                onClick={() => {
                                  const nextFbs = botFallbacks.filter((_, i) => i !== idx);
                                  void handleRouteChange(botProfileId || summaryDefaultProfileId, botEffort, nextFbs);
                                }}
                                className="w-6 h-6 rounded-[6px] flex items-center justify-center text-[var(--rok-text-muted)] hover:text-red-500 hover:bg-red-500/10 cursor-pointer disabled:opacity-30"
                              >
                                <X className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
            <div
              data-testid="detail-execution-mode-card"
              className="p-3.5 rounded-[14px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] space-y-2.5"
            >
              <div className="min-w-0">
                <div className="text-[13px] font-semibold text-[var(--rok-text-primary)]">
                  {bi('执行模式', 'Execution Mode', lang)}
                </div>
                <div className="text-[11.5px] text-[var(--rok-text-muted)] mt-0.5 leading-relaxed">
                  {bi(
                    '自适应（默认）在常规回合零额外开销，仅在长命令或并发任务时自动分叉并后台推进；单脑为严格串行单循环。',
                    'Adaptive (default) keeps zero overhead on normal turns and auto-forks or promotes background work when busy; Single runs strictly serially.',
                    lang,
                  )}
                </div>
              </div>
              <div className="flex flex-wrap gap-1 p-1 rounded-[12px] bg-[var(--rok-bg-surface-2)]">
                {(
                  [
                    { id: 'inherit', zh: '跟随全局', en: 'Inherit' },
                    { id: 'adaptive', zh: '自适应', en: 'Adaptive' },
                    { id: 'single', zh: '单脑', en: 'Single' },
                  ] as const
                ).map((opt) => {
                  const rawExecMode = (agent.executionMode as string | undefined) ?? 'inherit';
                  const curExecMode = rawExecMode === 'frontdesk' ? 'adaptive' : rawExecMode;
                  const active = curExecMode === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      data-testid={`detail-execution-mode-${opt.id}`}
                      onClick={() =>
                        void api
                          .updateAgent(agent.id, { executionMode: opt.id })
                          .then((res) => {
                            const rawAgent = (res as { agent?: typeof agent } | null)?.agent;
                            const nextAgent =
                              rawAgent && typeof rawAgent === 'object' && 'id' in rawAgent
                                ? rawAgent
                                : { ...agent, executionMode: opt.id };
                            upsertAgent(nextAgent);
                            pushToast(
                              bi(`已切换执行模式：${opt.zh}`, `Execution mode set to ${opt.en}`, lang),
                              'success',
                            );
                          })
                          .catch((err) =>
                            pushToast(
                              err instanceof Error
                                ? err.message
                                : bi('更新执行模式失败', 'Failed to update execution mode', lang),
                              'danger',
                            ),
                          )
                      }
                      className={`flex-1 min-w-[64px] h-7 px-2 rounded-[9px] text-[11px] font-semibold cursor-pointer transition ${
                        active
                          ? 'bg-[var(--rok-bg-card)] text-[var(--rok-text-primary)] shadow-xs'
                          : 'text-[var(--rok-text-muted)] hover:text-[var(--rok-text-primary)]'
                      }`}
                    >
                      {bi(opt.zh, opt.en, lang)}
                    </button>
                  );
                })}
              </div>
            </div>
            <p className="px-1 text-[11.5px] text-[var(--rok-text-muted)]">
              {bi('如要更换 Bot 头像或外观样式，请返回上一页点击头像。', 'To change Bot avatar or appearance style, go back and tap the avatar.', lang)}
            </p>
          </div>
        )}

        {/* Drill-down: Per-Bot Detailed Usage (default Today, colorful charts, one-click full report) */}
        {!isSubTabActive && localSubView === 'usage' && (() => {
          const totalsObj = (usageReport?.totals ?? {}) as {
            total?: number;
            input?: number;
            output?: number;
            cached?: number;
            cacheWrite?: number;
            reasoning?: number;
            requests?: number;
            failed?: number;
            cacheHitRate?: number | null;
            avgDurationMs?: number | null;
            p50DurationMs?: number | null;
            p95DurationMs?: number | null;
            avgTtftMs?: number | null;
            outputTokensPerSec?: number | null;
          };
          const changes = (usageReport as {
            changes?: {
              total?: number | null;
              totalTokens?: number | null;
              requests?: number | null;
            } | null;
          } | null)?.changes;
          const buckets = ((usageReport as { buckets?: UsageBucketLike[] } | null)?.buckets ?? []);
          const reportUnit = (usageReport as { range?: { unit?: string } } | null)?.range?.unit ?? (usageRange === 'today' ? 'hour' : 'day');
          const reportSeries = ((usageReport as { series?: string[] } | null)?.series ?? []);
          const recentItems = (
            (usageReport?.requests?.items as Array<Record<string, unknown>> | undefined) ??
            ((usageReport as { items?: Array<Record<string, unknown>> } | null)?.items ?? [])
          ).slice(0, 10);
          const models = usageReport?.dimensions?.model ?? [];
          const kinds = usageReport?.dimensions?.kind ?? [];
          const maxModelTotal = Math.max(1, ...models.map((m) => m.total));
          const maxKindTotal = Math.max(1, ...kinds.map((k) => k.total));
          const deltaTotal = formatDeltaPct(changes?.total ?? changes?.totalTokens);
          const deltaReqs = formatDeltaPct(changes?.requests);
          const cacheHitPct =
            totalsObj.cacheHitRate != null
              ? `${Math.round(totalsObj.cacheHitRate * 100)}%`
              : usageInputTokens > 0
                ? `${Math.round((usageCachedTokens / usageInputTokens) * 100)}%`
                : '—';

          return (
            <div data-testid="detail-usage-subview" className="space-y-3">
              {/* Top action bar: Bot label + one-click open full usage */}
              <div className="flex items-center justify-between gap-2">
                <span className="text-[12px] font-medium text-[var(--rok-text-muted)] truncate">
                  {agent.name}
                </span>
                <button
                  type="button"
                  data-testid="detail-usage-open-full-btn"
                  onClick={() => openFullUsage(null)}
                  className="h-7 px-2.5 rounded-full bg-[var(--rok-bg-card)] border border-[var(--rok-border)] hover:bg-[var(--rok-bg-surface-2)] text-[11px] font-semibold text-[var(--rok-text-primary)] inline-flex items-center gap-1 shrink-0 cursor-pointer transition"
                >
                  <span>{bi('完整用量统计', 'Full Usage', lang)}</span>
                  <ExternalLink className="w-3 h-3" />
                </button>
              </div>

              {/* Period selector (default Today) */}
              <div className="flex p-1 rounded-[12px] bg-[var(--rok-bg-surface-2)] gap-0.5 w-full">
                {(['today', '7d', '30d', 'all'] as const).map((r) => (
                  <button
                    key={r}
                    type="button"
                    data-testid={`detail-usage-range-${r}`}
                    onClick={() => setUsageRange(r)}
                    className={`flex-1 h-6 px-2 rounded-[8px] text-[11px] font-semibold cursor-pointer transition whitespace-nowrap ${
                      usageRange === r
                        ? 'bg-[var(--rok-bg-card)] text-[var(--rok-text-primary)] shadow-xs'
                        : 'text-[var(--rok-text-muted)] hover:text-[var(--rok-text-primary)]'
                    }`}
                  >
                    {r === 'today'
                      ? bi('今天', 'Today', lang)
                      : r === '7d'
                        ? bi('7 天', '7d', lang)
                        : r === '30d'
                          ? bi('30 天', '30d', lang)
                          : bi('全部', 'All', lang)}
                  </button>
                ))}
              </div>

              {/* 2x3 Rich KPI Summary */}
              <div className="grid grid-cols-2 gap-2">
                <div className="p-3 rounded-[14px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)]">
                  <div className="flex items-center justify-between gap-1 text-[11px] text-[var(--rok-text-muted)]">
                    <span>{bi('总 Token', 'Total Tokens', lang)}</span>
                    {deltaTotal && (
                      <span className="px-1.5 py-0.5 rounded-full text-[9.5px] font-semibold bg-[#2A78D6]/12 text-[#2A78D6]">
                        {deltaTotal}
                      </span>
                    )}
                  </div>
                  <div className="text-[17px] font-bold font-mono tabular-nums mt-0.5" title={usageTotalTokens.toLocaleString()}>
                    {formatTokenShort(usageTotalTokens)}
                  </div>
                </div>

                <div className="p-3 rounded-[14px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)]">
                  <div className="flex items-center justify-between gap-1 text-[11px] text-[var(--rok-text-muted)]">
                    <span>{bi('请求次数', 'Requests', lang)}</span>
                    {deltaReqs && (
                      <span className="px-1.5 py-0.5 rounded-full text-[9.5px] font-semibold bg-[#1BAF7A]/12 text-[#1BAF7A]">
                        {deltaReqs}
                      </span>
                    )}
                  </div>
                  <div className="text-[17px] font-bold font-mono tabular-nums mt-0.5">
                    {usageTotalRequests.toLocaleString()}
                  </div>
                  {(totalsObj.failed ?? 0) > 0 && (
                    <div className="text-[10.5px] text-[#E5484D] mt-0.5">
                      {bi(`失败 ${totalsObj.failed} 次`, `${totalsObj.failed} failed`, lang)}
                    </div>
                  )}
                </div>

                <div className="p-3 rounded-[14px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)]">
                  <div className="text-[11px] text-[var(--rok-text-muted)]">{bi('缓存命中率', 'Cache Hit Rate', lang)}</div>
                  <div className="text-[16px] font-bold font-mono tabular-nums mt-0.5 text-[#1BAF7A]">
                    {cacheHitPct}
                  </div>
                  <div className="text-[10.5px] text-[var(--rok-text-muted)] tabular-nums mt-0.5">
                    {bi(`命中 ${formatCompactCount(usageCachedTokens, lang)}`, `Read ${formatCompactCount(usageCachedTokens, lang)}`, lang)}
                  </div>
                </div>

                <div className="p-3 rounded-[14px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)]">
                  <div className="text-[11px] text-[var(--rok-text-muted)]">{bi('平均耗时', 'Avg. Latency', lang)}</div>
                  <div className="text-[16px] font-bold font-mono tabular-nums mt-0.5">
                    {formatLatencyMs(totalsObj.avgDurationMs)}
                  </div>
                  <div className="text-[10.5px] text-[var(--rok-text-muted)] tabular-nums mt-0.5">
                    {totalsObj.avgTtftMs != null
                      ? `${bi('首字', 'TTFT', lang)} ${formatLatencyMs(totalsObj.avgTtftMs)}`
                      : totalsObj.p50DurationMs != null
                        ? `P50 ${formatLatencyMs(totalsObj.p50DurationMs)}`
                        : bi('端到端平均', 'End-to-end avg', lang)}
                    {totalsObj.p95DurationMs != null ? ` · P95 ${formatLatencyMs(totalsObj.p95DurationMs)}` : ''}
                    {totalsObj.outputTokensPerSec != null && totalsObj.outputTokensPerSec > 0
                      ? ` · ${totalsObj.outputTokensPerSec.toFixed(1)} tok/s`
                      : ''}
                  </div>
                </div>

                <div className="p-3 rounded-[14px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)]">
                  <div className="flex items-center gap-1.5 text-[11px] text-[var(--rok-text-muted)]">
                    <span className="w-2 h-2 rounded-full shrink-0" style={{ backgroundColor: USAGE_COMPOSITION_COLORS.uncachedInput }} />
                    <span>{bi('输入 Token', 'Input', lang)}</span>
                  </div>
                  <div className="text-[15px] font-bold font-mono tabular-nums mt-0.5">
                    {usageInputTokens.toLocaleString()}
                  </div>
                  <div className="text-[10.5px] text-[var(--rok-text-muted)] tabular-nums mt-0.5">
                    {bi(
                      `未命中 ${Math.max(0, usageInputTokens - usageCachedTokens).toLocaleString()}`,
                      `Uncached ${Math.max(0, usageInputTokens - usageCachedTokens).toLocaleString()}`,
                      lang,
                    )}
                  </div>
                </div>

                <div className="p-3 rounded-[14px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)]">
                  <div className="flex items-center gap-1.5 text-[11px] text-[var(--rok-text-muted)]">
                    <span className="w-2 h-2 rounded-full shrink-0" style={{ backgroundColor: USAGE_COMPOSITION_COLORS.output }} />
                    <span>{bi('输出 Token', 'Output', lang)}</span>
                  </div>
                  <div className="text-[15px] font-bold font-mono tabular-nums mt-0.5">
                    {usageOutputTokens.toLocaleString()}
                  </div>
                  <div className="text-[10.5px] text-[var(--rok-text-muted)] tabular-nums mt-0.5">
                    {bi(`推理 ${usageReasoningTokens.toLocaleString()}`, `Reasoning ${usageReasoningTokens.toLocaleString()}`, lang)}
                  </div>
                </div>
              </div>

              {/* Colorful 4-segment Token composition bar */}
              <TokenCompositionBar
                input={usageInputTokens}
                output={usageOutputTokens}
                cached={usageCachedTokens}
                reasoning={usageReasoningTokens}
                cacheWrite={totalsObj.cacheWrite ?? 0}
                lang={lang}
                compact
              />

              {/* Colorful interactive stacked Trend chart */}
              <UsageStackedTrendChart
                buckets={buckets}
                unit={reportUnit}
                series={reportSeries.length > 0 ? reportSeries : models.map((m) => m.label || m.key)}
                mode={usageTrendMode}
                onModeChange={setUsageTrendMode}
                lang={lang}
                compact
                chartTestId="detail-usage-chart"
                tooltipTestId="detail-usage-tooltip"
                barTestIdPrefix="detail-usage-bar-"
              />

              {/* Colorful Model breakdown for THIS Bot */}
              {models.length > 0 && (
                <div className="p-3.5 rounded-[14px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] space-y-2.5">
                  <div className="text-[12px] font-semibold text-[var(--rok-text-secondary)]">
                    {bi('模型分布', 'By Model', lang)}
                  </div>
                  {models.map((row, idx) => {
                    const color = usageSeriesColor(idx + 1);
                    const share = usageTotalTokens > 0 ? Math.round((row.total / usageTotalTokens) * 100) : 0;
                    return (
                      <div key={row.key} className="space-y-1">
                        <div className="flex items-center justify-between text-[12px] gap-2">
                          <span className="inline-flex items-center gap-1.5 min-w-0">
                            <span className="w-2.5 h-2.5 rounded-[3px] shrink-0" style={{ backgroundColor: color }} />
                            <span className="font-mono truncate text-[var(--rok-text-primary)]">{row.label || row.key}</span>
                          </span>
                          <span className="font-mono tabular-nums text-[var(--rok-text-secondary)] shrink-0">
                            {formatCompactCount(row.total, lang)} · {share}%
                          </span>
                        </div>
                        <div className="h-1.5 rounded-full bg-[var(--rok-bg-surface-2)] overflow-hidden">
                          <div
                            className="h-full rounded-full"
                            style={{
                              width: `${Math.max(4, Math.round((row.total / maxModelTotal) * 100))}%`,
                              backgroundColor: color,
                            }}
                          />
                        </div>
                        <div className="flex items-center justify-between text-[10.5px] font-mono text-[var(--rok-text-muted)]">
                          <span>{row.requests} {bi('次请求', 'reqs', lang)}</span>
                          <span>
                            {formatCompactCount(row.input ?? 0, lang)}↑ · {formatCompactCount(row.output ?? 0, lang)}↓
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Request kind breakdown */}
              {kinds.length > 0 && (
                <div className="p-3.5 rounded-[14px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] space-y-2">
                  <div className="text-[12px] font-semibold text-[var(--rok-text-secondary)]">
                    {bi('调用场景', 'By Kind', lang)}
                  </div>
                  {kinds.map((row, idx) => {
                    const color = usageSeriesColor(idx + 3);
                    return (
                      <div key={row.key} className="space-y-1">
                        <div className="flex items-center justify-between text-[12px] gap-2">
                          <span className="inline-flex items-center gap-1.5">
                            <span className="w-2 h-2 rounded-full shrink-0" style={{ backgroundColor: color }} />
                            <span className="text-[var(--rok-text-primary)]">{formatKindLabel(row.key, lang)}</span>
                          </span>
                          <span className="font-mono tabular-nums text-[var(--rok-text-muted)] shrink-0">
                            {formatCompactCount(row.total, lang)} · {row.requests}
                          </span>
                        </div>
                        <div className="h-1.5 rounded-full bg-[var(--rok-bg-surface-2)] overflow-hidden">
                          <div
                            className="h-full rounded-full"
                            style={{
                              width: `${Math.max(4, Math.round((row.total / maxKindTotal) * 100))}%`,
                              backgroundColor: color,
                            }}
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Rich Recent calls */}
              {recentItems.length > 0 && (
                <div className="p-3.5 rounded-[14px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] space-y-2">
                  <div className="text-[12px] font-semibold text-[var(--rok-text-secondary)]">
                    {bi('最近调用', 'Recent Calls', lang)}
                  </div>
                  <div className="divide-y divide-[var(--rok-border-subtle)]">
                    {recentItems.map((it, idx) => {
                      const failed = String(it.status ?? '').toLowerCase() === 'error' || String(it.status ?? '').toLowerCase() === 'failed';
                      const reqInput = Number(it.input ?? 0);
                      const reqOutput = Number(it.output ?? 0);
                      const reqCached = Number(it.cached ?? 0);
                      const reqDurationMs =
                        typeof it.durationMs === 'number' && Number.isFinite(it.durationMs) ? it.durationMs : null;
                      const reqTtftMs =
                        typeof it.ttftMs === 'number' && Number.isFinite(it.ttftMs) ? it.ttftMs : null;
                      const reqCacheHitRate = resolveRequestCacheHitRate({
                        cacheHitRate: it.cacheHitRate,
                        cached: reqCached,
                        input: reqInput,
                      });
                      const reqOutputTps = resolveRequestOutputTps({
                        outputTokensPerSec: it.outputTokensPerSec,
                        output: reqOutput,
                        generationMs: it.generationMs,
                        durationMs: reqDurationMs,
                      });
                      return (
                        <div key={String(it.id ?? idx)} className="py-1.5 first:pt-0 last:pb-0 space-y-0.5 text-[11px]">
                          <div className="flex items-center justify-between gap-2">
                            <span className="inline-flex items-center gap-1.5 min-w-0">
                              <span
                                className="w-2 h-2 rounded-full shrink-0"
                                style={{ backgroundColor: failed ? USAGE_COMPOSITION_COLORS.failed : USAGE_COMPOSITION_COLORS.cacheRead }}
                              />
                              <span className="font-mono truncate text-[var(--rok-text-primary)]">{String(it.model ?? '—')}</span>
                              <span className="px-1.5 py-0.2 rounded-full bg-[var(--rok-bg-surface-2)] text-[9.5px] text-[var(--rok-text-secondary)] shrink-0">
                                {formatKindLabel(String(it.kind ?? 'chat'), lang)}
                              </span>
                            </span>
                            <span className="font-mono tabular-nums text-[var(--rok-text-muted)] shrink-0">
                              {formatClockTime((it.at as string | undefined) ?? (it.createdAtMs as number | undefined))}
                            </span>
                          </div>
                          <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 font-mono tabular-nums text-[10.5px] text-[var(--rok-text-muted)] pl-3.5">
                            <span className="inline-flex items-center gap-1.5">
                              <span className="text-[#2A78D6]" title={`${reqInput.toLocaleString()} tokens`}>
                                {formatTokenShort(reqInput)}↑
                              </span>
                              <span className="text-[#EB6834]" title={`${reqOutput.toLocaleString()} tokens`}>
                                {formatTokenShort(reqOutput)}↓
                              </span>
                              <span
                                className={reqCacheHitRate !== null && reqCacheHitRate > 0 ? 'text-[#1BAF7A]' : undefined}
                                title={`${reqCached.toLocaleString()} / ${reqInput.toLocaleString()} tokens`}
                              >
                                {bi('缓存', 'Cache', lang)} {formatCacheHitPct(reqCacheHitRate)}
                              </span>
                            </span>
                            <span>{formatLatencyMs(reqDurationMs)}</span>
                          </div>
                          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 font-mono tabular-nums text-[10px] text-[var(--rok-text-muted)] pl-3.5">
                            <span>{bi('首字', 'TTFT', lang)} {formatLatencyMs(reqTtftMs)}</span>
                            <span>{bi('速度', 'Speed', lang)} {formatSpeedTps(reqOutputTps)}</span>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {!usageLoading && usageTotalTokens === 0 && (
                <div className="py-5 text-center text-[12px] text-[var(--rok-text-muted)]">
                  {usageRange === 'today'
                    ? bi('今天此 Bot 暂无用量记录，可切换时间范围或打开完整统计', 'No usage recorded today — switch period or open full stats', lang)
                    : bi('该时间段内此 Bot 暂无用量记录', 'No usage recorded for this Bot in this period', lang)}
                </div>
              )}
            </div>
          );
        })()}

        {/* Drill-down: Detailed Context Window Inspector (Magpie colorful Treemap / Grid) */}
        {!isSubTabActive && localSubView === 'context' && (() => {
          const workerList = contextDetail?.workers ?? [];
          const activeWorker = selectedWorkerId
            ? workerList.find((w) => w.subagentId === selectedWorkerId) ?? null
            : null;
          const displayUsed = activeWorker ? activeWorker.usedTokens : ctxUsed;
          const displayTotal = activeWorker ? Math.max(1, activeWorker.contextWindowTokens) : ctxTotal;
          const displayPct = activeWorker
            ? activeWorker.usagePercent
            : ctxPct;
          const breakdownEntries = normalizeContextBreakdown(
            activeWorker ? activeWorker.breakdown : contextDetail?.breakdown,
          );
          const displayEntryCount = activeWorker
            ? activeWorker.messageCount
            : contextDetail?.compaction?.entryCount || chatEntriesCount;
          const breakdownTotal = Math.max(
            1,
            displayTotal,
            breakdownEntries.reduce((acc, [, v]) => acc + Number(v), 0),
          );
          const lastCompactedAtRaw = contextDetail?.compaction?.lastCompactedAtMs;
          const lastCompactedAt =
            typeof lastCompactedAtRaw === 'number' && Number.isFinite(lastCompactedAtRaw)
              ? lastCompactedAtRaw
              : null;
          const remainingTokens = Math.max(0, displayTotal - displayUsed);
          const thresholdTokens = activeWorker
            ? Math.round(displayTotal * ((contextDetail?.compaction?.workerPolicy?.stepThresholdPercent ?? 78) / 100))
            : typeof contextDetail?.compaction?.thresholdTokens === 'number'
              ? contextDetail.compaction.thresholdTokens
              : activeProfile?.summaryThresholdTokens ?? null;
          const agg = contextDetail?.aggregate;
          const workerPolicy = contextDetail?.compaction?.workerPolicy;
          const activeWorkerCachePct = activeWorker
            ? Math.round((activeWorker.promptCache?.hitRatio ?? 0) * 100)
            : 0;
          const explorerItems = activeWorker ? (contextDetail?.workerItems ?? []) : [];

          return (
            <div data-testid="detail-context-subview" className="space-y-3">
              {workerList.length > 0 && (
                <>
                  <div
                    data-testid="context-aggregate-bar"
                    className="px-3 py-2 rounded-[12px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] flex flex-wrap items-center justify-between gap-2 text-[11px]"
                  >
                    <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 tabular-nums">
                      <span className="font-semibold text-[var(--rok-text-primary)]">
                        {bi(`主 ${agg?.mainUsagePercent ?? ctxPct}%`, `Main ${agg?.mainUsagePercent ?? ctxPct}%`, lang)}
                      </span>
                      <span className="text-[var(--rok-text-muted)]">·</span>
                      <span className="text-[var(--rok-text-secondary)]">
                        {bi(
                          `子线程 ${agg?.workerCount ?? workerList.length}（运行 ${agg?.activeWorkerCount ?? workerList.filter((w) => w.status === 'running').length}）`,
                          `${agg?.workerCount ?? workerList.length} workers (${agg?.activeWorkerCount ?? workerList.filter((w) => w.status === 'running').length} active)`,
                          lang,
                        )}
                      </span>
                      <span className="text-[var(--rok-text-muted)]">·</span>
                      <span
                        className="font-semibold"
                        style={{
                          color: contextHealthColor(
                            agg?.maxUsagePercent ?? Math.max(ctxPct, ...workerList.map((w) => w.usagePercent)),
                          ),
                        }}
                      >
                        {bi(
                          `最高 ${agg?.maxUsagePercent ?? Math.max(ctxPct, ...workerList.map((w) => w.usagePercent))}%`,
                          `Max ${agg?.maxUsagePercent ?? Math.max(ctxPct, ...workerList.map((w) => w.usagePercent))}%`,
                          lang,
                        )}
                      </span>
                    </div>
                    <span className="font-mono text-[10.5px] text-[var(--rok-text-muted)] tabular-nums">
                      {bi('累计', 'Total', lang)}{' '}
                      {formatTokenShort(
                        agg?.totalUsedTokens ?? ctxUsed + workerList.reduce((s, w) => s + w.usedTokens, 0),
                      )}
                    </span>
                  </div>

                  <div
                    data-testid="context-thread-switcher"
                    className="flex items-center gap-1.5 overflow-x-auto rok-no-scrollbar pb-0.5"
                  >
                    <button
                      type="button"
                      data-testid="context-thread-tab-main"
                      onClick={() => {
                        setSelectedWorkerId(null);
                        loadContext(false, null);
                      }}
                      className={`h-7 px-2.5 rounded-full text-[11px] font-semibold whitespace-nowrap shrink-0 cursor-pointer transition border ${
                        !selectedWorkerId
                          ? 'bg-[var(--rok-accent)] text-[var(--rok-accent-text)] border-transparent'
                          : 'bg-[var(--rok-bg-card)] text-[var(--rok-text-secondary)] border-[var(--rok-border-subtle)] hover:text-[var(--rok-text-primary)]'
                      }`}
                    >
                      {bi(`主线程 ${ctxPct}%`, `Main ${ctxPct}%`, lang)}
                    </button>
                    {workerList.map((w) => {
                      const active = selectedWorkerId === w.subagentId;
                      const shortName = (w.promptPreview || w.subagentType).slice(0, 14);
                      return (
                        <button
                          key={w.subagentId}
                          type="button"
                          data-testid={`context-thread-tab-${w.subagentId}`}
                          onClick={() => {
                            setSelectedWorkerId(w.subagentId);
                            loadContext(true, w.subagentId);
                          }}
                          className={`h-7 px-2.5 rounded-full text-[11px] font-semibold whitespace-nowrap shrink-0 cursor-pointer transition border inline-flex items-center gap-1 ${
                            active
                              ? 'bg-[var(--rok-accent)] text-[var(--rok-accent-text)] border-transparent'
                              : 'bg-[var(--rok-bg-card)] text-[var(--rok-text-secondary)] border-[var(--rok-border-subtle)] hover:text-[var(--rok-text-primary)]'
                          }`}
                        >
                          <span className="truncate max-w-[110px]">{shortName}</span>
                          {w.isSticky && (
                            <span className={`text-[9.5px] px-1 rounded-full ${active ? 'bg-white/20' : 'bg-[var(--rok-accent)]/15 text-[var(--rok-accent)]'}`}>
                              Sticky
                            </span>
                          )}
                          <span className="font-mono tabular-nums opacity-90">{w.usagePercent}%</span>
                        </button>
                      );
                    })}
                  </div>
                </>
              )}

              <div className="p-3.5 rounded-[14px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] space-y-3">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <div className="text-[11.5px] text-[var(--rok-text-muted)]">
                      {activeWorker
                        ? bi('子线程已占用上下文', 'Worker Used Context', lang)
                        : bi('已占用上下文', 'Used Context', lang)}
                    </div>
                    <div
                      className="text-[20px] font-bold font-mono tabular-nums mt-0.5"
                      style={{ color: contextHealthColor(displayPct) }}
                    >
                      {displayPct}%
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 relative">
                    <button
                      type="button"
                      onClick={() => loadContext(true, selectedWorkerId)}
                      disabled={contextLoading}
                      className="h-7 px-2.5 rounded-full bg-[var(--rok-bg-surface-2)] text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                    >
                      <RefreshCw className={`w-3 h-3 ${contextLoading ? 'animate-spin' : ''}`} />
                      <span>{bi('刷新', 'Refresh', lang)}</span>
                    </button>
                    {workerList.length > 0 ? (
                      <div className="relative">
                        <button
                          type="button"
                          data-testid="compact-scope-menu-btn"
                          disabled={compacting}
                          onClick={() => setCompactMenuOpen((v) => !v)}
                          className="h-7 px-3 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-[11px] font-semibold cursor-pointer disabled:opacity-50"
                        >
                          {compacting ? bi('压缩中…', 'Compacting…', lang) : bi('压缩 ▾', 'Compact ▾', lang)}
                        </button>
                        {compactMenuOpen && (
                          <div
                            data-testid="compact-scope-menu"
                            className="absolute right-0 mt-1 w-48 rounded-[12px] bg-[var(--rok-bg-card)] border border-[var(--rok-border)] shadow-lg py-1 z-20 text-[11.5px]"
                          >
                            <button
                              type="button"
                              data-testid="compact-scope-main"
                              onClick={() => void handleCompactContext('main')}
                              className="w-full px-3 py-1.5 text-left hover:bg-[var(--rok-bg-surface-2)] cursor-pointer"
                            >
                              {bi('仅压缩主线程', 'Compact main only', lang)}
                            </button>
                            <button
                              type="button"
                              data-testid="compact-scope-workers"
                              onClick={() => void handleCompactContext('workers')}
                              className="w-full px-3 py-1.5 text-left hover:bg-[var(--rok-bg-surface-2)] cursor-pointer"
                            >
                              {bi('仅压缩子线程', 'Compact workers only', lang)}
                            </button>
                            <button
                              type="button"
                              data-testid="compact-scope-all"
                              onClick={() => void handleCompactContext('all')}
                              className="w-full px-3 py-1.5 text-left text-[var(--rok-danger)] hover:bg-[var(--rok-bg-surface-2)] cursor-pointer"
                            >
                              {bi('压缩主线程并清理空闲子线程', 'Compact main & reset idle workers', lang)}
                            </button>
                          </div>
                        )}
                      </div>
                    ) : (
                      <button
                        type="button"
                        data-testid="detail-context-compact-now-btn"
                        disabled={compacting}
                        onClick={() => void handleCompactContext()}
                        className="h-7 px-3 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-[11px] font-semibold cursor-pointer disabled:opacity-50"
                      >
                        {compacting ? bi('压缩中…', 'Compacting…', lang) : bi('立即压缩', 'Compact', lang)}
                      </button>
                    )}
                  </div>
                </div>

                {/* Mode switcher: Treemap vs 100-Cell Grid */}
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-medium text-[var(--rok-text-muted)]">
                    {bi('窗口可视化', 'Visualization', lang)}
                  </span>
                  <div className="inline-flex p-0.5 rounded-[10px] bg-[var(--rok-bg-surface-2)] gap-0.5">
                    {(
                      [
                        { id: 'treemap', zh: '色块', en: 'Treemap' },
                        { id: 'grid', zh: '网格', en: 'Grid' },
                      ] as const
                    ).map((m) => (
                      <button
                        key={m.id}
                        type="button"
                        data-testid={`context-mode-${m.id}`}
                        onClick={() => setContextChartMode(m.id)}
                        className={`h-6 px-2.5 rounded-[8px] text-[10.5px] font-semibold cursor-pointer transition ${
                          contextChartMode === m.id
                            ? 'bg-[var(--rok-bg-card)] text-[var(--rok-text-primary)] shadow-xs'
                            : 'text-[var(--rok-text-muted)] hover:text-[var(--rok-text-primary)]'
                        }`}
                      >
                        {bi(m.zh, m.en, lang)}
                      </button>
                    ))}
                  </div>
                </div>

                <ContextWindowVisualizer
                  breakdownEntries={breakdownEntries}
                  usedTokens={displayUsed}
                  totalTokens={displayTotal}
                  thresholdTokens={thresholdTokens}
                  mode={contextChartMode}
                  lang={lang}
                />

                <div className="grid grid-cols-3 gap-2 pt-0.5 text-[11.5px]">
                  <div className="p-2 rounded-[10px] bg-[var(--rok-bg-surface-2)]/60" title={displayUsed.toLocaleString()}>
                    <div className="text-[10.5px] text-[var(--rok-text-muted)]">{bi('已用', 'Used', lang)}</div>
                    <div className="font-mono font-semibold tabular-nums mt-0.5">{formatTokenShort(displayUsed)}</div>
                  </div>
                  <div className="p-2 rounded-[10px] bg-[var(--rok-bg-surface-2)]/60" title={remainingTokens.toLocaleString()}>
                    <div className="text-[10.5px] text-[var(--rok-text-muted)]">{bi('剩余', 'Remaining', lang)}</div>
                    <div className="font-mono font-semibold tabular-nums mt-0.5">{formatTokenShort(remainingTokens)}</div>
                  </div>
                  <div className="p-2 rounded-[10px] bg-[var(--rok-bg-surface-2)]/60" title={displayTotal.toLocaleString()}>
                    <div className="text-[10.5px] text-[var(--rok-text-muted)]">{bi('上限', 'Window', lang)}</div>
                    <div className="font-mono font-semibold tabular-nums mt-0.5">{formatTokenShort(displayTotal)}</div>
                  </div>
                </div>

                {activeWorker ? (
                  <div className="text-[11px] text-[var(--rok-text-muted)] flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-[var(--rok-border-subtle)] tabular-nums">
                    <span>
                      {bi(`消息：${displayEntryCount} 条 · ${activeWorker.stepsCompleted} 步`, `Messages: ${displayEntryCount} · ${activeWorker.stepsCompleted} steps`, lang)}
                    </span>
                    <span>
                      {activeWorkerCachePct > 0 ? `Cache ${activeWorkerCachePct}%` : bi('暂无缓存命中', 'No cache hits', lang)}
                      {activeWorker.usageTotals
                        ? ` · ${bi('累计', 'Total', lang)} ${formatTokenShort(activeWorker.usageTotals.totalTokens)}${
                            activeWorker.usageTotals.costUsd != null && activeWorker.usageTotals.costUsd > 0
                              ? ` ($${activeWorker.usageTotals.costUsd.toFixed(activeWorker.usageTotals.costUsd >= 1 ? 2 : 4)})`
                              : ''
                          }`
                        : ''}
                    </span>
                  </div>
                ) : (
                  <div className="text-[11px] text-[var(--rok-text-muted)] flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-[var(--rok-border-subtle)]">
                    <span>{bi(`消息记录：${displayEntryCount} 条`, `Entries: ${displayEntryCount}`, lang)}</span>
                    <span>
                      {lastCompactedAt
                        ? bi(`上次压缩：${new Date(lastCompactedAt).toLocaleDateString()}`, `Compacted: ${new Date(lastCompactedAt).toLocaleDateString()}`, lang)
                        : bi('尚未压缩过', 'Never compacted', lang)}
                    </span>
                  </div>
                )}

                {workerPolicy && !activeWorker && (
                  <div
                    data-testid="context-worker-policy"
                    className="text-[10.5px] text-[var(--rok-text-muted)] bg-[var(--rok-bg-surface-2)]/50 rounded-[8px] px-2.5 py-1.5"
                  >
                    {bi(
                      `子线程策略：${workerPolicy.resumeThresholdPercent}% 续接 / ${workerPolicy.stepThresholdPercent}% 步前自动压缩 · ${workerPolicy.idleCompactionEnabled ? '闲置自动压缩' : ''}${workerPolicy.overflowRetryEnabled ? ' · 溢出自动压缩重试' : ''}`,
                      `Worker policy: ${workerPolicy.resumeThresholdPercent}% resume / ${workerPolicy.stepThresholdPercent}% step compact${workerPolicy.idleCompactionEnabled ? ' · idle compact' : ''}${workerPolicy.overflowRetryEnabled ? ' · overflow retry' : ''}`,
                      lang,
                    )}
                  </div>
                )}
              </div>

              {activeWorker && explorerItems.length > 0 && (
                <div
                  data-testid="context-worker-items-card"
                  className="p-3.5 rounded-[14px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] space-y-2"
                >
                  <div className="text-[12px] font-semibold text-[var(--rok-text-secondary)]">
                    {bi('子线程上下文条目', 'Worker Context Items', lang)}
                  </div>
                  <div className="space-y-1.5 max-h-[220px] overflow-y-auto pr-1">
                    {explorerItems.slice(0, 30).map((it, idx) => (
                      <div
                        key={it.id || `${idx}`}
                        className="p-2 rounded-[8px] bg-[var(--rok-bg-surface-2)]/60 text-[11px] flex items-start justify-between gap-2"
                      >
                        <div className="min-w-0">
                          <div className="font-medium text-[var(--rok-text-primary)] truncate">
                            {it.label || it.category || 'item'}
                          </div>
                          {it.preview && (
                            <div className="text-[10.5px] text-[var(--rok-text-muted)] line-clamp-2 mt-0.5">
                              {it.preview}
                            </div>
                          )}
                        </div>
                        <span className="font-mono text-[10.5px] text-[var(--rok-text-muted)] shrink-0 tabular-nums">
                          {formatTokenShort(it.tokens)}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {breakdownEntries.length > 0 && (
                <div className="p-3.5 rounded-[14px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] space-y-2.5">
                  <div className="text-[12px] font-semibold text-[var(--rok-text-secondary)]">
                    {bi('分类构成', 'Breakdown', lang)}
                  </div>
                  <div className="space-y-2.5">
                    {breakdownEntries.map(([k, v], idx) => {
                      const val = Number(v);
                      const style = resolveContextCategoryStyle(k, idx);
                      const sharePct = Math.round((val / breakdownTotal) * 1000) / 10;
                      return (
                        <div key={k} className="space-y-1">
                          <div className="flex items-center justify-between text-[12px] gap-2">
                            <span className="inline-flex items-center gap-2 text-[var(--rok-text-primary)] truncate">
                              <span
                                className="w-2.5 h-2.5 rounded-[3px] shrink-0"
                                style={{ backgroundColor: style.solid }}
                              />
                              <span className="truncate font-medium">{bi(style.zh, style.en, lang)}</span>
                            </span>
                            <span className="font-mono tabular-nums text-[var(--rok-text-primary)] shrink-0" title={val.toLocaleString()}>
                              {formatTokenShort(val)}{' '}
                              <span className="text-[var(--rok-text-muted)]">({sharePct}%)</span>
                            </span>
                          </div>
                          <div className="h-1.5 rounded-full bg-[var(--rok-bg-surface-2)] overflow-hidden">
                            <div
                              className="h-full rounded-full"
                              style={{
                                width: `${Math.max(2, sharePct)}%`,
                                backgroundColor: style.solid,
                              }}
                            />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {contextDetail?.legacyToolBloat && contextDetail.legacyToolBloat.toolEntries > 0 && (
                <div
                  data-testid="detail-context-slim-card"
                  className="p-3.5 rounded-[14px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] flex items-center justify-between gap-3"
                >
                  <div className="min-w-0">
                    <div className="text-[12.5px] font-semibold text-[var(--rok-text-primary)]">
                      {bi('旧工具上下文瘦身', 'Slim Tool History', lang)}
                    </div>
                    <div className="text-[11px] text-[var(--rok-text-muted)] mt-0.5 tabular-nums">
                      {bi(
                        `历史工具记录 ${contextDetail.legacyToolBloat.toolEntries} 条（占比 ${contextDetail.legacyToolBloat.toolSharePercent}%）· 仅归档模型上下文，不删聊天展示`,
                        `${contextDetail.legacyToolBloat.toolEntries} tool entries (${contextDetail.legacyToolBloat.toolSharePercent}% share) · keeps visual chat history intact`,
                        lang,
                      )}
                    </div>
                  </div>
                  <button
                    type="button"
                    data-testid="detail-context-slim-btn"
                    disabled={slimming}
                    onClick={() => void handleSlimContext()}
                    className="h-7 px-3 rounded-full border border-[var(--rok-border)] bg-[var(--rok-bg-surface-2)] hover:bg-[var(--rok-ripple)] text-[11px] font-semibold cursor-pointer shrink-0 disabled:opacity-50"
                  >
                    {slimming ? bi('瘦身中…', 'Slimming…', lang) : bi('瘦身旧上下文', 'Slim Tool History', lang)}
                  </button>
                </div>
              )}

              {(contextDetail?.workers?.length ?? 0) > 0 && (
                <div
                  data-testid="detail-worker-contexts-card"
                  className="p-3.5 rounded-[14px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] space-y-2.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="text-[12px] font-semibold text-[var(--rok-text-secondary)]">
                      {bi('工作子线程上下文', 'Worker Contexts', lang)}
                    </div>
                    <span className="text-[10.5px] font-mono text-[var(--rok-text-muted)] tabular-nums">
                      {contextDetail!.workers!.length}
                    </span>
                  </div>
                  <div className="space-y-2.5">
                    {contextDetail!.workers!.map((w) => {
                      const isBusy = busyWorkerId === w.subagentId;
                      const cachePct = Math.round((w.promptCache?.hitRatio ?? 0) * 100);
                      const canCompact = w.status !== 'running' && w.status !== 'archived';
                      return (
                        <div
                          key={w.subagentId}
                          data-testid={`worker-context-row-${w.subagentId}`}
                          className="p-2.5 rounded-[10px] bg-[var(--rok-bg-surface-2)]/60 space-y-1.5"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex items-center gap-1.5 min-w-0">
                              <span
                                className={`w-2 h-2 rounded-full shrink-0 ${
                                  w.status === 'running'
                                    ? 'bg-[var(--rok-success)] animate-pulse'
                                    : w.status === 'error'
                                      ? 'bg-[var(--rok-danger)]'
                                      : 'bg-[var(--rok-text-muted)]/60'
                                }`}
                              />
                              <span className="text-[11.5px] font-medium truncate text-[var(--rok-text-primary)]">
                                {w.promptPreview || w.subagentType}
                              </span>
                              {w.isSticky && (
                                <span
                                  data-testid={`worker-sticky-badge-${w.subagentId}`}
                                  className="px-1.5 py-0.5 rounded-full bg-[var(--rok-accent)]/15 text-[var(--rok-accent)] text-[10px] font-semibold shrink-0"
                                >
                                  Sticky
                                </span>
                              )}
                            </div>
                            <div className="flex items-center gap-1 shrink-0">
                              <button
                                type="button"
                                data-testid={`worker-compact-btn-${w.subagentId}`}
                                disabled={!canCompact || isBusy}
                                onClick={() => void handleCompactWorker(w.subagentId)}
                                className="h-6 px-2 rounded-full border border-[var(--rok-border-subtle)] bg-[var(--rok-bg-card)] text-[10.5px] font-medium cursor-pointer disabled:opacity-40"
                              >
                                {bi('压缩', 'Compact', lang)}
                              </button>
                              <button
                                type="button"
                                data-testid={`worker-reset-btn-${w.subagentId}`}
                                disabled={isBusy}
                                onClick={() => void handleResetWorker(w.subagentId)}
                                className="h-6 px-2 rounded-full border border-[var(--rok-border-subtle)] bg-[var(--rok-bg-card)] text-[10.5px] font-medium text-[var(--rok-text-secondary)] cursor-pointer disabled:opacity-40"
                              >
                                {bi('重置', 'Reset', lang)}
                              </button>
                            </div>
                          </div>
                          <div className="flex items-center justify-between text-[10.5px] text-[var(--rok-text-muted)] font-mono gap-2">
                            <span className="truncate">
                              {w.model || w.subagentType} · {bi(`${w.stepsCompleted} 步`, `${w.stepsCompleted} steps`, lang)}
                              {cachePct > 0 ? ` · cache ${cachePct}%` : ''}
                              {w.usageTotals
                                ? ` · ${formatTokenShort(w.usageTotals.totalTokens)}${
                                    w.usageTotals.costUsd != null && w.usageTotals.costUsd > 0
                                      ? ` ($${w.usageTotals.costUsd.toFixed(w.usageTotals.costUsd >= 1 ? 2 : 4)})`
                                      : ''
                                  }`
                                : ''}
                            </span>
                            <span className="tabular-nums shrink-0">
                              {formatTokenShort(w.usedTokens)} / {formatTokenShort(w.contextWindowTokens)} ({w.usagePercent}%)
                            </span>
                          </div>
                          <div className="h-1 rounded-full bg-[var(--rok-bg-card)] overflow-hidden">
                            <div
                              className="h-full rounded-full"
                              style={{
                                width: `${Math.min(100, Math.max(w.usedTokens > 0 ? 2 : 0, w.usagePercent))}%`,
                                backgroundColor: contextHealthColor(w.usagePercent),
                              }}
                            />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          );
        })()}

        {!isSubTabActive && localSubView === 'persona' && (
          <div data-testid="detail-persona-subview" className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[12px] font-medium text-[var(--rok-text-muted)]">
                {bi('完整简介与指令', 'Full Bio & Instructions', lang)}
              </span>
              <button
                type="button"
                data-testid="detail-instructions-edit-btn"
                onClick={() => {
                  setInstructionsDraft(agent.description ?? '');
                  setInstructionsOpen(true);
                }}
                className="h-7 px-3 rounded-full border border-[var(--rok-border)] bg-[var(--rok-bg-card)] hover:bg-[var(--rok-bg-surface-2)] text-[12px] font-medium inline-flex items-center gap-1 cursor-pointer transition"
              >
                <Pencil className="w-3 h-3" />
                <span>{bi('编辑', 'Edit', lang)}</span>
              </button>
            </div>
            <div className="rounded-[14px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] p-3.5 text-[13px] leading-relaxed">
              {agent.description?.trim() ? (
                <MarkdownContent content={agent.description} />
              ) : (
                <p className="text-[var(--rok-text-muted)]">
                  {bi('还没有设置简介与人设，点击右上角「编辑」使用 Markdown 编写。', 'No bio or persona set yet. Tap Edit to write instructions in Markdown.', lang)}
                </p>
              )}
            </div>
          </div>
        )}

        {normalizedTab === 'files' && <LibrarySubTab agentId={agent.id} />}

        {normalizedTab === 'tools' && <BotToolsSubTab agentId={agent.id} />}

        {normalizedTab === 'skills' && (
          <div data-testid="detail-skills-tab" className="space-y-4">
            <SkillsPanel agentId={agent.id} />

            <div className="pt-3 border-t border-[var(--rok-border-subtle)] space-y-2">
              <h3 className="text-[12px] font-medium text-[var(--rok-text-muted)]">
                {bi('已绑定工作流', 'Bound Workflows', lang)}
              </h3>
              {workflows.length === 0 ? (
                <div className="p-3 rounded-[14px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] text-xs text-[var(--rok-text-muted)]">
                  {bi('暂无已绑定工作流', 'No workflows bound yet', lang)}
                </div>
              ) : (
                <div className="space-y-2">
                  {workflows.map((w) => (
                    <div
                      key={w.id}
                      className="p-3 rounded-[14px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] flex items-center justify-between text-[13.5px]"
                    >
                      <span className="font-medium truncate">{w.name}</span>
                      {w.publishedByCurrentUser && (
                        <span className="text-[11px] px-2 py-0.5 rounded-full bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)]">
                          {bi('已发布', 'Published', lang)}
                        </span>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}

        {normalizedTab === 'routines' && <RoutinesSubTab agentId={agent.id} />}

        {normalizedTab === 'notifications' && (
          <div data-testid="detail-notifications-tab" className="space-y-3.5">
            <div className="p-3.5 rounded-[14px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] flex items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="text-[13.5px] font-semibold text-[var(--rok-text-primary)]">
                  {bi('推送更新通知', 'Notify on updates', lang)}
                </div>
                <div className="text-[11.5px] text-[var(--rok-text-muted)] mt-0.5">
                  {bi('该 Bot 完成回复或需要确认时发送通知', 'Alert when this Bot replies or needs input', lang)}
                </div>
              </div>
              <RokBotSwitch
                checked={agent.notifyOnUpdatesEnabled}
                onChange={(checked) =>
                  void api.setAgentNotifyOnUpdates(agent.id, checked).then(() => loadAgents())
                }
              />
            </div>

            <div className="p-3.5 rounded-[14px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] space-y-3">
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-[13.5px] font-semibold text-[var(--rok-text-primary)]">
                    {bi('主动互动模式', 'Proactive outreach', lang)}
                  </div>
                  <div className="text-[11.5px] text-[var(--rok-text-muted)] mt-0.5">
                    {bi('控制此 Bot 是否会主动跟进或汇报', 'Control whether this Bot checks in proactively', lang)}
                  </div>
                </div>
                <RokBotSwitch
                  checked={Boolean(proactiveCfg.enabled)}
                  onChange={(checked) =>
                    void api
                      .updateBotProactive(agent.id, { ...proactiveCfg, enabled: checked })
                      .then((res) => {
                        const cfg = (res as { config?: Record<string, unknown> }).config ?? res;
                        setProactiveCfg(cfg && typeof cfg === 'object' ? cfg : { ...proactiveCfg, enabled: checked });
                      })
                      .catch(() => setProactiveCfg({ ...proactiveCfg, enabled: checked }))
                  }
                />
              </div>

              <div className="flex flex-wrap gap-1 p-1 rounded-[12px] bg-[var(--rok-bg-surface-2)]">
                {(
                  [
                    { id: 'inherit', zh: '跟随全局', en: 'Inherit' },
                    { id: 'full', zh: '全量', en: 'Full' },
                    { id: 'task_only', zh: '仅任务', en: 'Tasks' },
                    { id: 'off', zh: '关闭', en: 'Off' },
                  ] as const
                ).map((opt) => {
                  const curMode = String(proactiveCfg.mode ?? 'inherit');
                  const active = curMode === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() =>
                        void api
                          .updateBotProactive(agent.id, { ...proactiveCfg, mode: opt.id })
                          .then((res) => {
                            const cfg = (res as { config?: Record<string, unknown> }).config ?? res;
                            setProactiveCfg(cfg && typeof cfg === 'object' ? cfg : { ...proactiveCfg, mode: opt.id });
                          })
                          .catch(() => setProactiveCfg({ ...proactiveCfg, mode: opt.id }))
                      }
                      className={`flex-1 h-7 px-2 rounded-[9px] text-[11px] font-semibold cursor-pointer transition ${
                        active
                          ? 'bg-[var(--rok-bg-card)] text-[var(--rok-text-primary)] shadow-xs'
                          : 'text-[var(--rok-text-muted)] hover:text-[var(--rok-text-primary)]'
                      }`}
                    >
                      {bi(opt.zh, opt.en, lang)}
                    </button>
                  );
                })}
              </div>

              <div className="pt-2 border-t border-[var(--rok-border-subtle)] space-y-2">
                <div className="text-[12px] font-semibold text-[var(--rok-text-primary)]">
                  {bi('主动语音来电', 'Proactive voice calls', lang)}
                </div>
                <div className="flex flex-wrap gap-1 p-1 rounded-[12px] bg-[var(--rok-bg-surface-2)]">
                  {(
                    [
                      { id: 'inherit', zh: '跟随全局', en: 'Inherit' },
                      { id: 'on', zh: '允许来电', en: 'Allow' },
                      { id: 'off', zh: '关闭', en: 'Off' },
                    ] as const
                  ).map((opt) => {
                    const curCallMode = String(proactiveCfg.proactiveCallMode ?? 'inherit');
                    const active = curCallMode === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() =>
                          void api
                            .updateBotProactive(agent.id, { ...proactiveCfg, proactiveCallMode: opt.id })
                            .then((res) => {
                              const cfg = (res as { config?: Record<string, unknown> }).config ?? res;
                              setProactiveCfg(cfg && typeof cfg === 'object' ? cfg : { ...proactiveCfg, proactiveCallMode: opt.id });
                            })
                            .catch(() => setProactiveCfg({ ...proactiveCfg, proactiveCallMode: opt.id }))
                        }
                        className={`flex-1 h-7 px-2 rounded-[9px] text-[11px] font-semibold cursor-pointer transition ${
                          active
                            ? 'bg-[var(--rok-bg-card)] text-[var(--rok-text-primary)] shadow-xs'
                            : 'text-[var(--rok-text-muted)] hover:text-[var(--rok-text-primary)]'
                        }`}
                      >
                        {bi(opt.zh, opt.en, lang)}
                      </button>
                    );
                  })}
                </div>
              </div>

              <button
                type="button"
                onClick={() =>
                  void api
                    .testBotProactive(agent.id)
                    .then(() => pushToast(bi('已触发测试互动', 'Proactive test triggered', lang), 'success'))
                    .catch((err) => pushToast(err instanceof Error ? err.message : 'Failed', 'danger'))
                }
                className="w-full h-8 rounded-full border border-[var(--rok-border)] bg-[var(--rok-bg-surface-2)] hover:bg-[var(--rok-ripple)] text-[12px] font-semibold cursor-pointer transition"
              >
                {bi('立即测试主动互动', 'Test proactive outreach', lang)}
              </button>
            </div>
          </div>
        )}

        {normalizedTab === 'memory' && <ContextSubTab agentId={agent.id} />}

        {normalizedTab === 'computer' && <ComputerSubTab agentId={agent.id} />}
      </div>

      {/* Edit Instructions Markdown Modal */}
      <Modal
        open={instructionsOpen}
        onClose={() => !instructionsSaving && setInstructionsOpen(false)}
        title={bi('编辑指令 (Markdown)', 'Edit Instructions (Markdown)', lang)}
        maxWidthClass="max-w-2xl"
      >
        <div className="p-4">
          <MarkdownDocumentEditor
            value={instructionsDraft}
            onChange={setInstructionsDraft}
            savedValue={agent.description ?? ''}
            saving={instructionsSaving}
            rows={12}
            maxLength={8000}
            defaultMode="edit"
            autoFocus
            minHeightClass="min-h-[260px]"
            saveLabel={bi('保存指令', 'Save Instructions', lang)}
            placeholder={bi('使用 Markdown 编写 Bot 的人设、工作规范与约束…', 'Write Bot instructions in Markdown…', lang)}
            onSave={() => {
              setInstructionsSaving(true);
              void api
                .updateAgent(agent.id, { description: instructionsDraft.trim() })
                .then((res) => {
                  const rawAgent = (res as { agent?: typeof agent } | null)?.agent;
                  const nextAgent = rawAgent && typeof rawAgent === 'object' && 'id' in rawAgent
                    ? rawAgent
                    : { ...agent, description: instructionsDraft.trim() };
                  upsertAgent(nextAgent);
                  pushToast(bi('指令已保存', 'Instructions saved', lang), 'success');
                  setInstructionsOpen(false);
                })
                .catch((err) => {
                  pushToast(err instanceof Error ? err.message : bi('保存指令失败', 'Failed to save instructions', lang), 'danger');
                })
                .finally(() => setInstructionsSaving(false));
            }}
          />
        </div>
      </Modal>

      {/* Edit name / title / persona modal (custom RokBotSelect, zero native dropdowns) */}
      <Modal
        open={editOpen}
        onClose={() => setEditOpen(false)}
        title={bi('编辑资料', 'Edit profile', lang)}
        maxWidthClass="max-w-lg"
      >
        <form onSubmit={handleSaveProfile} className="p-5 space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-[12px] font-medium text-[var(--rok-text-secondary)] mb-1.5">
                {bi('名称', 'Name', lang)}
              </label>
              <input
                ref={editNameInputRef}
                type="text"
                autoFocus
                required
                value={editName}
                onChange={(e) => setEditName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) e.stopPropagation();
                }}
                className="w-full h-10 px-3 rounded-[12px] border border-[var(--rok-border-subtle)] bg-[var(--rok-bg-surface-2)]/75 focus:bg-[var(--rok-bg-card)] focus:border-[var(--rok-text-primary)]/40 text-[13.5px] outline-none transition"
              />
            </div>
            <div>
              <label className="block text-[12px] font-medium text-[var(--rok-text-secondary)] mb-1.5">
                {bi('头衔', 'Subtitle', lang)}
              </label>
              <input
                type="text"
                value={editTitle}
                onChange={(e) => setEditTitle(e.target.value)}
                placeholder={bi('可选，显示在名称下方', 'Optional subtitle', lang)}
                className="w-full h-10 px-3 rounded-[12px] border border-[var(--rok-border-subtle)] bg-[var(--rok-bg-surface-2)]/75 focus:bg-[var(--rok-bg-card)] focus:border-[var(--rok-text-primary)]/40 text-[13.5px] outline-none transition"
              />
            </div>
          </div>
          <div>
            <label className="block text-[12px] font-medium text-[var(--rok-text-secondary)] mb-1.5">
              {bi('指令 / 人设 (Markdown)', 'Persona / Instructions (Markdown)', lang)}
            </label>
            <MarkdownDocumentEditor
              value={editDesc}
              onChange={setEditDesc}
              rows={5}
              maxLength={8000}
              showSaveButton={false}
              placeholder={bi('使用 Markdown 编写 Bot 的人设、目标与规则…', 'Write Bot persona & instructions in Markdown…', lang)}
              minHeightClass="min-h-[120px]"
            />
          </div>
          {!agent.isGroup && (
            <div className="p-3.5 rounded-[14px] bg-[var(--rok-bg-paper)] border border-[var(--rok-border-subtle)] grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label
                  htmlFor="edit-profile-voice-select"
                  className="block text-[12px] font-medium text-[var(--rok-text-secondary)] mb-1.5"
                >
                  {bi('语音音色', 'Voice', lang)}
                </label>
                <RokBotSelect
                  id="edit-profile-voice-select"
                  testId="edit-profile-voice-select"
                  value={editVoiceId}
                  onChange={setEditVoiceId}
                  searchable
                  searchPlaceholder={bi('搜索音色…', 'Search voices…', lang)}
                  options={[
                    { value: '', label: bi('跟随全局默认', 'System default', lang) },
                    ...(editVoiceId && !voiceOptions.some((v) => v.id === editVoiceId)
                      ? [{ value: editVoiceId, label: editVoiceId }]
                      : []),
                    ...voiceOptions.map((v) => ({ value: v.id, label: v.name })),
                  ]}
                />
              </div>
              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <label
                    htmlFor="edit-profile-speed-select"
                    className="block text-[12px] font-medium text-[var(--rok-text-secondary)]"
                  >
                    {bi('语速', 'Voice Speed', lang)}
                  </label>
                  <span
                    data-testid="edit-profile-speed-value"
                    className="text-[11.5px] font-mono text-[var(--rok-text-muted)] tabular-nums"
                  >
                    {editVoiceSpeed.toFixed(2).replace(/\.00$/, '.0')}x
                  </span>
                </div>
                <RokBotSelect
                  id="edit-profile-speed-select"
                  testId="edit-profile-speed-select"
                  value={String(editVoiceSpeed)}
                  onChange={(v) => setEditVoiceSpeed(Number(v))}
                  searchable={false}
                  options={[
                    ...(!BOT_VOICE_SPEED_OPTIONS.includes(editVoiceSpeed as 1.0)
                      ? [{ value: String(editVoiceSpeed), label: `${editVoiceSpeed}x` }]
                      : []),
                    ...BOT_VOICE_SPEED_OPTIONS.map((sp) => ({ value: String(sp), label: `${sp}x` })),
                  ]}
                />
              </div>
            </div>
          )}
          <div className="flex justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={() => setEditOpen(false)}
              className="h-9 px-4 rounded-full bg-[var(--rok-bg-surface-2)] hover:opacity-85 text-[13px] font-medium cursor-pointer transition"
            >
              {bi('取消', 'Cancel', lang)}
            </button>
            <button
              type="submit"
              className="h-9 px-5 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] hover:opacity-90 text-[13px] font-semibold cursor-pointer transition"
            >
              {bi('保存', 'Save', lang)}
            </button>
          </div>
        </form>
      </Modal>

      {/* Full Avatar Studio Modal: Unified 14 Shapes + 12 Swatches + 5 Styles + Upload + AI Generate + Clear */}
      <Modal
        open={avatarModalOpen}
        onClose={() => setAvatarModalOpen(false)}
        title={
          agent.isGroup
            ? bi('群组头像', 'Group Avatar', lang)
            : bi('设置头像', 'Avatar Studio', lang)
        }
        testId="avatar-studio-modal"
      >
        <div className="p-4 space-y-4 max-h-[76vh] overflow-y-auto">
          {/* Live Hero Preview */}
          <div className="flex items-center gap-4 p-3.5 rounded-[18px] bg-[var(--rok-bg-surface-2)]/70 border border-[var(--rok-border-subtle)]">
            <div className="relative shrink-0">
              <RokBotLivingAvatar
                id={agent.id}
                name={agent.name}
                avatarStyle={currentAvatarStyle}
                avatarShape={currentAvatarShape}
                avatarColor={currentAvatarColor}
                avatarUrl={agent.avatarUrl}
                avatarDataUrl={agent.avatarDataUrl}
                avatarVersion={currentAvatarVersion}
                isGroup={agent.isGroup}
                memberAgents={members}
                size={68}
                thinking={avatarBusy}
              />
              {avatarBusy && (
                <span className="absolute inset-0 rounded-full bg-black/40 flex items-center justify-center">
                  <Loader2 className="w-5 h-5 text-white animate-spin" />
                </span>
              )}
            </div>
            <div className="flex-1 min-w-0">
              <div className="text-[14.5px] font-semibold truncate">{agent.name}</div>
              <div className="text-[12px] text-[var(--rok-text-muted)] mt-0.5">
                {hasCustomAvatarImage
                  ? bi('当前使用自定义图片头像', 'Using custom photo avatar', lang)
                  : agent.isGroup
                    ? bi('当前使用群成员拼图头像', 'Using group member mosaic avatar', lang)
                    : bi('当前使用灵动有机轮廓头像', 'Using organic living Bot avatar', lang)}
              </div>
            </div>
            <button
              type="button"
              data-testid="avatar-studio-clear-btn"
              disabled={avatarUploading}
              onClick={() => void handleClearCustomAvatar()}
              title={bi('清除自定义头像并恢复默认', 'Clear custom avatar & restore default', lang)}
              className="h-8 px-3 rounded-full border border-[var(--rok-border)] bg-[var(--rok-bg-card)] hover:bg-[var(--rok-bg-surface-2)] text-[12px] font-medium flex items-center gap-1.5 cursor-pointer shrink-0 disabled:opacity-50"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              <span>{bi('重置', 'Reset', lang)}</span>
            </button>
          </div>

          {/* 3-Tab Switcher (Custom / Photo / AI) */}
          {!agent.isGroup && (
            <SegmentedTabs
              testId="avatar-studio-tabs"
              fullWidth
              size="sm"
              value={studioTab}
              onChange={setStudioTab}
              ariaLabel={bi('头像工作室标签', 'Avatar Studio Tabs', lang)}
              items={[
                { id: 'custom', label: bi('灵动定制', 'Custom', lang), testId: 'avatar-studio-tab-custom' },
                { id: 'photo', label: bi('照片裁切', 'Photo', lang), testId: 'avatar-studio-tab-photo' },
                { id: 'ai', label: bi('AI 生成', 'AI Generate', lang), testId: 'avatar-studio-tab-ai' },
              ]}
            />
          )}

          {/* Tab 1: Unified 20 Organic Shapes, 12 Canonical Color Swatches & 5 Styles (Bot only) */}
          {!agent.isGroup && studioTab === 'custom' && (
            <div data-testid="avatar-studio-custom" className="space-y-3.5">
              <div className="flex items-center justify-between">
                <span className="text-xs font-bold text-[var(--rok-text-secondary)] uppercase">
                  {bi('形状', 'Shape', lang)}
                </span>
                <span className="text-[11px] text-[var(--rok-text-muted)]">
                  {bi('流体光球 · 默认', 'Fluid Orb · Default', lang)}
                </span>
              </div>

              {/* 20 Icon-only Organic Shapes (4x5 grid, mobile-aligned borderless + carved halo ring) */}
              <div data-testid="avatar-studio-shapes-grid" className="grid grid-cols-5 gap-2 justify-items-center py-0.5">
                {PICKER_AVATAR_SHAPES.map((sh) => {
                  const normCur = resolveAvatarShape(currentAvatarShape)?.id ?? 'blob';
                  const selected = normCur === sh.id || (normCur === 'tile' && sh.id === 'square');
                  return (
                    <button
                      key={sh.id}
                      type="button"
                      data-testid={`avatar-studio-shape-${sh.id}`}
                      aria-pressed={selected}
                      aria-label={bi(sh.zh, sh.en, lang)}
                      onClick={() => void handleShapeChange(sh.id)}
                      style={selected ? ({ '--tw-ring-color': currentAvatarColor } as React.CSSProperties) : undefined}
                      className={`w-14 h-14 rounded-full flex items-center justify-center cursor-pointer transition-transform duration-150 hover:scale-105 active:scale-95 ${
                        selected
                          ? 'ring-2 ring-offset-2 ring-offset-[var(--rok-bg-card)]'
                          : ''
                      }`}
                    >
                      <RokBotLivingAvatar
                        id={`studio-shape-${sh.id}`}
                        name={agent.name}
                        avatarStyle={currentAvatarStyle}
                        avatarShape={sh.id}
                        avatarColor={currentAvatarColor}
                        size={40}
                      />
                    </button>
                  );
                })}
              </div>

              {/* 12 Canonical Color Swatches (6x2 grid matching ref-desktop-1.11/05b) */}
              <div
                data-testid="avatar-studio-swatches-grid"
                className="grid grid-cols-6 gap-2.5 justify-items-center pt-1"
              >
                {CANONICAL_AVATAR_SWATCHES.map((c) => {
                  const selected = currentAvatarColor.toLowerCase() === c.toLowerCase();
                  return (
                    <button
                      key={c}
                      type="button"
                      data-testid={`avatar-studio-color-${c.slice(1)}`}
                      aria-pressed={selected}
                      aria-label={c}
                      onClick={() => void handleColorChange(c)}
                      className={`w-7 h-7 rounded-full cursor-pointer transition-transform hover:scale-110 ${
                        selected
                          ? 'ring-2 ring-offset-2 ring-[var(--rok-accent)] ring-offset-[var(--rok-bg-card)]'
                          : ''
                      }`}
                      style={{ backgroundColor: c }}
                    />
                  );
                })}
              </div>

              {/* 5 Living Styles (orb #1 official default) */}
              <div className="flex flex-wrap gap-1.5 pt-1">
                {BOT_AVATAR_STYLES.map((st) => {
                  const selected = currentAvatarStyle === st.id;
                  return (
                    <button
                      key={st.id}
                      type="button"
                      data-testid={`avatar-studio-style-${st.id}`}
                      aria-pressed={selected}
                      onClick={() => void handleStyleChange(st.id)}
                      className={`h-7 px-2.5 rounded-full text-[12px] font-medium border cursor-pointer transition ${
                        selected
                          ? 'bg-[var(--rok-accent)] text-[var(--rok-accent-text)] border-transparent'
                          : 'bg-[var(--rok-bg-surface-2)] border-[var(--rok-border)] hover:border-[var(--rok-text-muted)]'
                      }`}
                    >
                      {bi(st.nameZh, st.nameEn, lang)}
                      {st.id === 'orb' ? bi(' · 默认', ' · Default', lang) : ''}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* Tab 2: Upload Local Image -> Interactive Circular Photo Cropper Modal */}
          {(agent.isGroup || studioTab === 'photo') && (
            <div data-testid="avatar-studio-photo" className="space-y-3 pt-1">
              <div className="text-xs font-bold text-[var(--rok-text-secondary)] uppercase">
                {bi('上传本地图片并裁切', 'Upload & Crop Photo', lang)}
              </div>
              <p className="text-xs text-[var(--rok-text-muted)] m-0">
                {bi(
                  '选择图片后可拖动、滚轮/双指缩放与双击 1x/2x 精准裁切为圆形头像（256×256 PNG）。',
                  'Choose an image to open the interactive circular cropper (zoom, pan, double-click 1x/2x, 256×256 PNG).',
                  lang,
                )}
              </p>
              <label className="w-full h-11 px-4 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] hover:opacity-90 flex items-center justify-center gap-2 text-sm font-semibold cursor-pointer transition">
                <Upload className="w-4 h-4" />
                <span>
                  {avatarUploading
                    ? bi('处理中…', 'Uploading…', lang)
                    : bi('选择图片打开裁切器', 'Choose Image & Crop', lang)}
                </span>
                <input
                  data-testid="avatar-studio-upload-input"
                  type="file"
                  accept="image/*"
                  className="hidden"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    e.target.value = '';
                    if (f) handleOpenPhotoCropper(f);
                  }}
                />
              </label>
              {hasCustomAvatarImage && (
                <button
                  type="button"
                  data-testid="avatar-studio-recrop-btn"
                  onClick={() => {
                    setCropFile(null);
                    setCropInitialSrc(agent.avatarDataUrl || agent.avatarUrl || null);
                    setCropperOpen(true);
                  }}
                  className="w-full h-9 px-4 rounded-full border border-[var(--rok-border)] bg-[var(--rok-bg-card)] hover:bg-[var(--rok-bg-surface-2)] text-xs font-semibold cursor-pointer transition"
                >
                  {bi('重新裁切当前照片', 'Re-crop Current Photo', lang)}
                </button>
              )}
            </div>
          )}

          {/* Tab 3: AI Auto-Generate Avatar with 4 Presets (Bot only) */}
          {!agent.isGroup && studioTab === 'ai' && (
            <div
              data-testid="avatar-studio-ai"
              className="space-y-2.5 pt-1"
            >
              <div className="text-xs font-bold text-[var(--rok-text-secondary)] uppercase">
                {bi('AI 自动生成头像', 'AI Avatar Generator', lang)}
              </div>

              <div className="flex flex-wrap gap-1.5">
                {AI_AVATAR_PRESETS.map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    data-testid={`avatar-preset-${preset.id}`}
                    onClick={() => setAvatarPrompt(bi(preset.promptZh, preset.promptEn, lang))}
                    className="h-7 px-2.5 rounded-full border border-[var(--rok-border)] bg-[var(--rok-bg-surface-2)]/70 hover:bg-[var(--rok-bg-surface-2)] text-[12px] font-medium cursor-pointer transition"
                  >
                    {bi(preset.zh, preset.en, lang)}
                  </button>
                ))}
              </div>

              <div className="flex gap-2">
                <input
                  type="text"
                  data-testid="avatar-studio-prompt-input"
                  value={avatarPrompt}
                  onChange={(e) => setAvatarPrompt(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                    if (e.key === 'Enter' && avatarPrompt.trim() && !avatarGenerating) {
                      e.preventDefault();
                      void handleGenerateAvatar();
                    }
                  }}
                  placeholder={bi('描述头像风格，例如：赛博工程师', 'Describe avatar style…', lang)}
                  className="flex-1 h-10 px-3 rounded-[12px] bg-[var(--rok-bg-surface-2)] text-sm outline-none focus:ring-2 focus:ring-[var(--rok-accent)]"
                />
                <button
                  type="button"
                  data-testid="avatar-studio-generate-btn"
                  disabled={avatarGenerating || !avatarPrompt.trim()}
                  onClick={() => void handleGenerateAvatar()}
                  className="h-10 px-4 rounded-[12px] bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-sm font-semibold cursor-pointer disabled:opacity-50 shrink-0"
                >
                  {avatarGenerating ? '…' : bi('生成', 'Generate', lang)}
                </button>
              </div>

              {generatedPreview && (
                <div className="flex flex-col items-center gap-3 pt-2">
                  <img
                    data-testid="avatar-studio-preview-img"
                    src={generatedPreview}
                    alt="Generated avatar"
                    className="w-32 h-32 rounded-[24px] object-cover border border-[var(--rok-border)] shadow-sm"
                  />
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      data-testid="avatar-studio-ai-crop-btn"
                      onClick={() => {
                        setCropFile(null);
                        setCropInitialSrc(generatedPreview);
                        setCropperOpen(true);
                      }}
                      className="h-9 px-4 rounded-full bg-[var(--rok-bg-surface-2)] text-xs font-semibold cursor-pointer"
                    >
                      {bi('裁切', 'Crop', lang)}
                    </button>
                    <button
                      type="button"
                      data-testid="avatar-studio-apply-btn"
                      disabled={avatarUploading}
                      onClick={() => void handleApplyGeneratedAvatar()}
                      className="h-9 px-5 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-sm font-semibold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-60"
                    >
                      {avatarUploading && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                      <span>{avatarUploading ? bi('应用中…', 'Applying…', lang) : bi('设为头像', 'Use this avatar', lang)}</span>
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </Modal>

      <AvatarPhotoCropperModal
        open={cropperOpen}
        file={cropFile}
        initialSrc={cropInitialSrc}
        lang={lang}
        saving={avatarUploading}
        onClose={() => {
          setCropperOpen(false);
          setCropFile(null);
          setCropInitialSrc(null);
        }}
        onSave={handleSaveCroppedAvatar}
      />
    </aside>
  );
};

export const BotDetailPanel = React.memo(BotDetailPanelInner);
BotDetailPanel.displayName = 'BotDetailPanel';
