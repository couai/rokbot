import React, { useCallback, useEffect, useRef, useState } from 'react';
import { RokBotSelect } from '@/components/common/RokBotSelect';
import { StructuredMemoryList } from '@/components/common/StructuredMemoryList';
import type { BotMemoryEntry } from '@/transport/api-client';
import {
  AlertTriangle,
  Brain,
  Check,
  ChevronDown,
  ChevronLeft,
  Clock,
  Copy,
  Download,
  ExternalLink,
  Eye,
  EyeOff,
  Globe,
  Hand,
  Loader2,
  Lock,
  Monitor,
  Pause,
  Pencil,
  Play,
  Plug,
  Plus,
  RefreshCw,
  Save,
  Sparkles,
  Trash2,
  Undo2,
  Upload,
  Zap,
} from 'lucide-react';
import {
  buildCronFromVisual,
  formatCronSchedule,
  formatNextRunFullTime,
  formatNextRunTime,
  formatRoutineTriggerSummary,
  isValidCronExpression,
  normalizeCronMacro,
  parseCronToVisual,
  type AutomationSummary,
  type BotToolPermissions,
  type CanvasMetadata,
  type ForeverBoxStatusResponse,
  type InstalledConnector,
  type LibraryFile,
  type LibraryLink,
  type LibraryPage,
  type LibraryUnifiedItem,
  type ToolPermissionLevel,
  type VisualCronFrequency,
  type VisualCronState,
} from '@rokbot/protocol';
import { copyTextToClipboard } from '@/lib/clipboard';
import { bi, formatBytes, formatListTime } from '@/lib/i18n';
import { isAdminAccount } from '@/lib/permissions';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import {
  detailCacheKeys,
  fetchWithSwr,
  getBotDetailCacheValue,
  invalidateBotDetailCacheKey,
  setBotDetailCache,
  type LibraryCachePayload,
} from '@/lib/bot-detail-cache';
import {
  api,
  TransportError,
  type AutomationWebhookCredentialResponse,
  type ContextOverviewItem,
  type RoutineRunRecord,
  type WebhookDeliveryLog,
  type WebhookTestDelivery,
} from '@/transport';
import {
  AudioNowPlayingModal,
  DocumentPreviewModal,
  resolveFileVisual,
} from '@/components/chat/AttachmentPreview';
import { CanvasViewerModal } from '@/components/canvas/CanvasViewerModal';
import { Modal } from '@/components/common/Modal';
import { RokBotSwitch } from '@/components/common/RokBotSwitch';
import { BotScreenPreviewCard } from '@/components/computer/BotScreenPreviewCard';
import { MarkdownDocumentEditor } from '@/components/common/MarkdownDocumentEditor';
import { getSafeHttpUrl } from '@/lib/url-safety';

function getSafeLibraryHttpUrl(rawUrl: string | undefined): string | null {
  return getSafeHttpUrl(rawUrl);
}

function bytesToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

type RoutineTriggerKind = 'cron' | 'webhook' | 'event' | 'manual';
type RoutineUnattendedPolicy = 'ask' | 'allow-read-only' | 'allow-all' | 'skip';

const ROUTINE_UNATTENDED_POLICY_META: Record<
  RoutineUnattendedPolicy,
  {
    labelZh: string;
    labelEn: string;
    shortZh: string;
    shortEn: string;
    descZh: string;
    descEn: string;
  }
> = {
  ask: {
    labelZh: 'ask — 弹出审批卡',
    labelEn: 'ask — Prompt for approval',
    shortZh: 'ask · 弹出审批卡',
    shortEn: 'ask · Ask',
    descZh: '遇到需审批操作时弹出审批卡等待人工确认（超时将安全跳过）。',
    descEn: 'Prompts with an approval card for gated actions (expires safely if unattended).',
  },
  'allow-read-only': {
    labelZh: 'allow-read-only — 仅放行只读',
    labelEn: 'allow-read-only — Auto-allow read-only',
    shortZh: 'allow-read-only · 仅放行只读',
    shortEn: 'allow-read-only · Read-only',
    descZh: '自动放行只读工具与安全只读命令，写入或高风险操作仍需审批。',
    descEn: 'Auto-allows verified read-only tools/commands; mutating actions still require approval.',
  },
  skip: {
    labelZh: 'skip — 自动跳过',
    labelEn: 'skip — Skip gated actions',
    shortZh: 'skip · 自动跳过',
    shortEn: 'skip · Skip',
    descZh: '遇到需要审批的操作时直接跳过，不阻塞任务执行。',
    descEn: 'Skips any approval-gated action immediately without blocking.',
  },
  'allow-all': {
    labelZh: 'allow-all — 全部放行（仅管理员）',
    labelEn: 'allow-all — Allow all (admin only)',
    shortZh: 'allow-all · 全部放行',
    shortEn: 'allow-all · Allow all',
    descZh: '自动放行全部运行时审批（仅管理员可配置，仍受全局拦截与角色禁用策略约束）。',
    descEn: 'Auto-allows all runtime approval prompts (admin-only; global block & role deny policies still apply).',
  },
};

function getRoutineUnattendedPolicyMeta(policy: RoutineUnattendedPolicy, isAdmin: boolean) {
  if (isAdmin || policy !== 'allow-all') {
    return ROUTINE_UNATTENDED_POLICY_META[policy];
  }
  return {
    labelZh: 'allow-all — 自动放行（仅个人与常规工具）',
    labelEn: 'allow-all — Auto-allow (personal & standard tools)',
    shortZh: 'allow-all · 自动放行（个人工具）',
    shortEn: 'allow-all · Auto-allow (personal)',
    descZh:
      '自动放行你个人的非特权连接器/MCP 与常规内置工具；Bot 电脑/桌面自动化（box_*/await_shell/send_file/computer_*/cua_*/acp_*/oasis_*）、管理员共享连接器、Host 级插件写操作及角色禁用工具仍需审批。',
    descEn:
      'Auto-allows your personal non-privileged connectors/MCP and standard built-in tools; Bot computer/desktop automation (box_*, await_shell, send_file, computer_*, cua_*, acp_*, oasis_*), admin-shared connectors, Host plugin write actions, and role-denied tools still require approval.',
  };
}

function normalizeRoutineUnattendedPolicy(raw: unknown): RoutineUnattendedPolicy {
  if (raw === 'allow-read-only' || raw === 'allow-all' || raw === 'skip') return raw;
  return 'ask';
}

type RoutineItem = AutomationSummary & {
  triggerType?: RoutineTriggerKind | string;
  timeZone?: string;
  eventTrigger?: Record<string, unknown>;
  webhook?: { id: string } | null;
};

const ROUTINE_TIMEZONES = [
  'Asia/Shanghai',
  'America/New_York',
  'America/Los_Angeles',
  'Europe/London',
  'UTC',
];

const CRON_VISUAL_PRESETS = [
  { labelZh: '每天 09:00', labelEn: 'Daily 09:00', cron: '0 9 * * *' },
  { labelZh: '每小时', labelEn: 'Hourly', cron: '0 * * * *' },
  { labelZh: '工作日 09:00', labelEn: 'Weekdays 09:00', cron: '0 9 * * 1-5' },
  { labelZh: '每周一 10:00', labelEn: 'Mondays 10:00', cron: '0 10 * * 1' },
];

function resolveRoutineTriggerType(r: RoutineItem): RoutineTriggerKind {
  if (r.triggerType === 'webhook' || r.schedule?.kind === 'webhook') return 'webhook';
  if (r.triggerType === 'event' || r.schedule?.kind === 'event') return 'event';
  if (r.triggerType === 'manual' || r.schedule?.kind === 'manual') return 'manual';
  return 'cron';
}

function resolveRoutineCron(r: RoutineItem): string {
  return (r.schedule?.cron || r.cron || '').trim();
}

function resolveRoutineTimeZone(r: RoutineItem): string {
  return (r.timeZone || r.schedule?.timeZone || '').trim();
}

function browserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || '';
  } catch {
    return '';
  }
}

function pad2(n: number): string {
  return String(Math.max(0, Math.trunc(n))).padStart(2, '0');
}

function visualTimeValue(hour: number, minute: number): string {
  return `${pad2(hour)}:${pad2(minute)}`;
}

function parseVisualTimeValue(value: string): { hour: number; minute: number } | null {
  const match = /^(\d{1,2}):(\d{2})/.exec(value.trim());
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (!Number.isInteger(hour) || !Number.isInteger(minute) || hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    return null;
  }
  return { hour, minute };
}

const ROUTINE_VISUAL_FREQUENCIES: ReadonlyArray<{
  key: VisualCronFrequency;
  zh: string;
  en: string;
}> = [
  { key: 'hourly', zh: '每小时', en: 'Hourly' },
  { key: 'daily', zh: '每天', en: 'Daily' },
  { key: 'weekdays', zh: '工作日', en: 'Weekdays' },
  { key: 'weekly', zh: '每周', en: 'Weekly' },
  { key: 'monthly', zh: '每月', en: 'Monthly' },
  { key: 'interval', zh: '间隔', en: 'Interval' },
  { key: 'custom', zh: '自定义', en: 'Custom' },
];

const ROUTINE_WEEKDAY_ORDER = [1, 2, 3, 4, 5, 6, 0];
const ROUTINE_WEEKDAY_ZH: Record<number, string> = {
  0: '日',
  1: '一',
  2: '二',
  3: '三',
  4: '四',
  5: '五',
  6: '六',
};
const ROUTINE_WEEKDAY_EN: Record<number, string> = {
  0: 'Sun',
  1: 'Mon',
  2: 'Tue',
  3: 'Wed',
  4: 'Thu',
  5: 'Fri',
  6: 'Sat',
};

export const RoutinesSubTab: React.FC<{ agentId: string }> = ({ agentId }) => {
  const lang = useSessionStore((s) => s.lang);
  const activeAccount = useSessionStore((s) => s.activeAccount);
  const isAdmin = isAdminAccount(activeAccount);
  const pushToast = useUiStore((s) => s.pushToast);

  const [routines, setRoutines] = useState<RoutineItem[]>(
    () => getBotDetailCacheValue<RoutineItem[]>(detailCacheKeys.routines(agentId)) ?? [],
  );
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [formMode, setFormMode] = useState<'closed' | 'create' | 'edit'>('closed');
  const [editingId, setEditingId] = useState<string | null>(null);

  const [name, setName] = useState('');
  const [triggerType, setTriggerType] = useState<RoutineTriggerKind>('cron');
  const [cron, setCron] = useState('0 9 * * *');
  const [visualCron, setVisualCron] = useState<VisualCronState>(() => parseCronToVisual('0 9 * * *'));
  const [cronError, setCronError] = useState<string | null>(null);
  const [timeZone, setTimeZone] = useState<string>(() => {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai';
    } catch {
      return 'Asia/Shanghai';
    }
  });
  const [eventName, setEventName] = useState('file.changed');
  const [unattendedPolicy, setUnattendedPolicy] = useState<RoutineUnattendedPolicy>('ask');
  const [prompt, setPrompt] = useState('');
  const [saving, setSaving] = useState(false);

  const [webhookCred, setWebhookCred] = useState<(AutomationWebhookCredentialResponse & { targetUrl?: string; headers?: Record<string, string> }) | null>(null);
  const [credLoading, setCredLoading] = useState(false);
  const [showSecret, setShowSecret] = useState(false);
  const [showHeader, setShowHeader] = useState(false);
  const [webhookTargetUrl, setWebhookTargetUrl] = useState('');
  const [inboundAuthHeader, setInboundAuthHeader] = useState('');
  const [webhookHeaderRows, setWebhookHeaderRows] = useState<Array<{ id: string; key: string; value: string }>>([]);
  const [webhookSaving, setWebhookSaving] = useState(false);
  const [webhookRotating, setWebhookRotating] = useState(false);
  const [needsReconnectConnectors, setNeedsReconnectConnectors] = useState<Array<{ id: string; name: string; status: string }>>([]);
  const openConnectors = useUiStore((s) => s.openConnectors);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [runs, setRuns] = useState<RoutineRunRecord[]>([]);
  const [runsCursor, setRunsCursor] = useState<string | null>(null);
  const [runsLoading, setRunsLoading] = useState(false);
  const [rerunning, setRerunning] = useState(false);
  const [expandedRunIds, setExpandedRunIds] = useState<Record<string, boolean>>({});
  const [testingRun, setTestingRun] = useState(false);
  const [testStatus, setTestStatus] = useState<{ ok: boolean; text: string } | null>(null);
  const [testingWebhook, setTestingWebhook] = useState(false);
  const [webhookTestDelivery, setWebhookTestDelivery] = useState<WebhookTestDelivery | null>(null);
  const [webhookTestStatus, setWebhookTestStatus] = useState<number | null>(null);
  const [webhookTestError, setWebhookTestError] = useState<string | null>(null);
  const [webhookLogsOpen, setWebhookLogsOpen] = useState(false);
  const [webhookLogsLoading, setWebhookLogsLoading] = useState(false);
  const [webhookLogs, setWebhookLogs] = useState<WebhookDeliveryLog[]>([]);
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);

  // Per-routine serialization queue to prevent rapid toggle races
  const toggleQueueRef = useRef<Map<string, Promise<void>>>(new Map());
  const latestEnabledIntentRef = useRef<Map<string, boolean>>(new Map());
  const routinesSeqRef = useRef(0);
  const runsSeqRef = useRef(0);
  const webhookLogsSeqRef = useRef(0);

  useEffect(() => {
    return () => {
      routinesSeqRef.current += 1;
      runsSeqRef.current += 1;
      webhookLogsSeqRef.current += 1;
    };
  }, []);

  const load = useCallback(
    (force = false) => {
      const seq = ++routinesSeqRef.current;
      const key = detailCacheKeys.routines(agentId);
      const cached = getBotDetailCacheValue<RoutineItem[]>(key);
      if (cached !== undefined) {
        setRoutines(cached);
      }
      void fetchWithSwr(
        key,
        () =>
          api
            .getAgentAutomations(agentId)
            .then((list) => (Array.isArray(list) ? list : [])),
        { force },
      )
        .then((list) => {
          if (seq === routinesSeqRef.current) setRoutines(list);
        })
        .catch(() => {
          if (seq === routinesSeqRef.current && cached === undefined) setRoutines([]);
        });
    },
    [agentId],
  );

  useEffect(() => {
    let cancelled = false;
    setSelectedId(null);
    setFormMode('closed');
    setTestStatus(null);
    setDeleteConfirmOpen(false);
    load();
    if (typeof api.listConnectors === 'function') {
      void api
        .listConnectors()
        .then((list) => {
          if (cancelled) return;
          const items = Array.isArray(list) ? (list as Array<Record<string, unknown>>) : [];
          const bad = items
            .filter((c) => {
              const st = String(c.status ?? '').toLowerCase();
              return st === 'needs_reconnect' || st === 'expired' || st === 'error';
            })
            .map((c) => ({
              id: String(c.id ?? ''),
              name: String(c.name ?? c.catalogId ?? c.id ?? ''),
              status: String(c.status ?? ''),
            }));
          setNeedsReconnectConnectors(bad);
        })
        .catch(() => {
          if (!cancelled) setNeedsReconnectConnectors([]);
        });
    }
    return () => {
      cancelled = true;
      routinesSeqRef.current += 1;
      runsSeqRef.current += 1;
      webhookLogsSeqRef.current += 1;
    };
  }, [agentId, load]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const selectedRoutine = routines.find((r) => r.id === selectedId) ?? null;
  const selectedTriggerType = selectedRoutine ? resolveRoutineTriggerType(selectedRoutine) : null;

  const loadRuns = useCallback(
    (automationId: string, cursor?: string) => {
      const seq = ++runsSeqRef.current;
      setRunsLoading(true);
      if (cursor) {
        void api
          .listAutomationRuns(automationId, { cursor, limit: 10 })
          .then((page) => {
            if (seq !== runsSeqRef.current) return;
            const extra = (Array.isArray(page?.runs) ? page.runs : []) as unknown as RoutineRunRecord[];
            setRuns((prev) => [...prev, ...extra]);
            setRunsCursor(page?.nextCursor ?? null);
          })
          .catch(() => {
            if (seq === runsSeqRef.current) setRunsCursor(null);
          })
          .finally(() => {
            if (seq === runsSeqRef.current) setRunsLoading(false);
          });
        return;
      }
      void api
        .getAutomationRuns(agentId, automationId, 10)
        .then((list) => {
          if (seq !== runsSeqRef.current) return;
          const items = Array.isArray(list) ? list : [];
          setRuns(items);
          setRunsCursor(null);
          if (items.length === 10 && typeof api.listAutomationRuns === 'function') {
            void api
              .listAutomationRuns(automationId, { limit: 10 })
              .then((page) => {
                if (seq === runsSeqRef.current && page?.nextCursor) {
                  setRunsCursor(page.nextCursor);
                }
              })
              .catch(() => undefined);
          }
        })
        .catch(() => {
          if (seq === runsSeqRef.current) setRuns([]);
        })
        .finally(() => {
          if (seq === runsSeqRef.current) setRunsLoading(false);
        });
    },
    [agentId],
  );

  const handleRerun = async (automationId: string) => {
    if (rerunning) return;
    setRerunning(true);
    try {
      await api.rerunAutomation(automationId);
      pushToast(bi('已触发重新运行', 'Triggered rerun', lang), 'success');
      loadRuns(automationId);
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Rerun failed', 'danger');
    } finally {
      setRerunning(false);
    }
  };

  useEffect(() => {
    setShowSecret(false);
    setShowHeader(false);
    setWebhookCred(null);
    setWebhookTargetUrl('');
    setInboundAuthHeader('');
    setWebhookHeaderRows([]);
    setWebhookTestDelivery(null);
    setWebhookTestStatus(null);
    setWebhookTestError(null);
    setWebhookLogsOpen(false);
    setWebhookLogs([]);
    setRuns([]);
    setExpandedRunIds({});
    setTestStatus(null);
    if (!selectedRoutine) return;
    loadRuns(selectedRoutine.id);
    if (selectedTriggerType !== 'webhook') return;
    let cancelled = false;
    setCredLoading(true);
    void api
      .getAutomationWebhookCredential(agentId, selectedRoutine.id)
      .then((cred) => {
        if (!cancelled) {
          setWebhookCred(cred);
          setWebhookTargetUrl(typeof cred?.targetUrl === 'string' ? cred.targetUrl : '');
          setInboundAuthHeader(cred?.inboundTokenHeader || cred?.inboundSignatureHeader || '');
          const hdrs = cred?.headers && typeof cred.headers === 'object' ? Object.entries(cred.headers) : [];
          setWebhookHeaderRows(hdrs.map(([key, value], idx) => ({ id: `hdr-${idx}-${key}`, key, value: String(value ?? '') })));
          const wid = cred?.webhookId || selectedRoutine.webhook?.id;
          if (wid && typeof api.getWebhookLogs === 'function') {
            void api
              .getWebhookLogs(wid)
              .then((logs) => {
                if (!cancelled) setWebhookLogs(Array.isArray(logs) ? logs : []);
              })
              .catch(() => undefined);
          }
        }
      })
      .catch(() => {
        if (!cancelled) setWebhookCred(null);
      })
      .finally(() => {
        if (!cancelled) setCredLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [agentId, selectedRoutine?.id, selectedTriggerType, loadRuns]);

  const loadWebhookLogs = useCallback(async (webhookId: string) => {
    if (!webhookId || typeof api.getWebhookLogs !== 'function') return;
    const seq = ++webhookLogsSeqRef.current;
    setWebhookLogsLoading(true);
    try {
      const logs = await api.getWebhookLogs(webhookId);
      if (seq === webhookLogsSeqRef.current) {
        setWebhookLogs(Array.isArray(logs) ? logs : []);
      }
    } catch {
      if (seq === webhookLogsSeqRef.current) {
        setWebhookLogs([]);
      }
    } finally {
      if (seq === webhookLogsSeqRef.current) {
        setWebhookLogsLoading(false);
      }
    }
  }, []);

  const handleTestWebhook = async (webhookId: string) => {
    if (!webhookId || testingWebhook) return;
    setTestingWebhook(true);
    setWebhookTestDelivery(null);
    setWebhookTestStatus(null);
    setWebhookTestError(null);
    try {
      const res = await api.testWebhook(webhookId);
      const status =
        typeof res?.delivery?.statusCode === 'number'
          ? res.delivery.statusCode
          : res?.ok
            ? 200
            : null;
      const delivery = res?.delivery ?? {
        ok: Boolean(res?.ok),
        ...(status !== null ? { statusCode: status } : {}),
      };
      setWebhookTestStatus(status);
      setWebhookTestDelivery(delivery);
      if (delivery.ok) {
        pushToast(bi('Webhook 测试投递成功', 'Webhook test delivered', lang), 'success');
      } else {
        pushToast(delivery.error || bi('Webhook 测试未通过', 'Webhook test failed', lang), 'warning');
      }
      await loadWebhookLogs(webhookId);
    } catch (err) {
      const status = err instanceof TransportError && err.status > 0 ? err.status : null;
      const msg = err instanceof Error ? err.message : bi('Webhook 测试失败', 'Webhook test failed', lang);
      setWebhookTestStatus(status);
      setWebhookTestError(msg);
      pushToast(msg, 'danger');
      await loadWebhookLogs(webhookId);
    } finally {
      setTestingWebhook(false);
    }
  };

  const handleSerializedToggle = (routineId: string, nextEnabled: boolean) => {
    const previous = routines.find((r) => r.id === routineId)?.enabled ?? !nextEnabled;
    latestEnabledIntentRef.current.set(routineId, nextEnabled);
    setRoutines((prev) =>
      prev.map((r) => (r.id === routineId ? { ...r, enabled: nextEnabled } : r)),
    );

    const prevChain = toggleQueueRef.current.get(routineId) ?? Promise.resolve();
    const nextChain = prevChain
      .catch(() => undefined)
      .then(async () => {
        try {
          await api.setAgentAutomationEnabled(agentId, routineId, nextEnabled);
        } catch (err) {
          if (latestEnabledIntentRef.current.get(routineId) === nextEnabled) {
            setRoutines((prev) =>
              prev.map((r) => (r.id === routineId ? { ...r, enabled: previous } : r)),
            );
            pushToast(err instanceof Error ? err.message : bi('切换失败', 'Toggle failed', lang), 'danger');
          }
        }
      });
    toggleQueueRef.current.set(routineId, nextChain);
  };

  const handleTestRoutine = async (routineId: string) => {
    setTestingRun(true);
    setTestStatus(null);
    try {
      await api.runAgentAutomationNow(agentId, routineId);
      const okMsg = bi('测试运行已触发', 'Test run triggered', lang);
      setTestStatus({ ok: true, text: okMsg });
      pushToast(okMsg, 'success');
      loadRuns(routineId);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : bi('测试运行失败', 'Test run failed', lang);
      setTestStatus({ ok: false, text: errMsg });
      pushToast(errMsg, 'danger');
    } finally {
      setTestingRun(false);
    }
  };

  const handleConfirmDeleteRoutine = async () => {
    if (!selectedRoutine) return;
    setDeleting(true);
    try {
      await api.deleteAgentAutomation(agentId, selectedRoutine.id);
      setDeleteConfirmOpen(false);
      setSelectedId(null);
      // Drop the row right away and bypass the SWR cache: without `force` the
      // 20s detail cache keeps serving the deleted routine (stale card in UI).
      setRoutines((prev) => prev.filter((r) => r.id !== selectedRoutine.id));
      invalidateBotDetailCacheKey(detailCacheKeys.routines(agentId));
      load(true);
      pushToast(bi('已删除例行任务', 'Routine deleted', lang), 'info');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : bi('删除失败', 'Delete failed', lang), 'danger');
    } finally {
      setDeleting(false);
    }
  };

  const resolveGatewayFullUrl = (pathOrUrl: string): string => {
    if (/^https?:\/\//i.test(pathOrUrl)) return pathOrUrl;
    const base =
      activeAccount?.gatewayUrl?.replace(/\/+$/, '') ||
      (typeof window !== 'undefined' && window.location.protocol.startsWith('http')
        ? window.location.origin
        : 'http://192.168.31.169:18990');
    return `${base}${pathOrUrl.startsWith('/') ? pathOrUrl : `/${pathOrUrl}`}`;
  };

  const copyText = async (key: string, value: string, labelZh: string, labelEn: string) => {
    try {
      await copyTextToClipboard(value);
      setCopiedKey(key);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopiedKey(null), 1500);
      pushToast(bi(`已复制${labelZh}`, `Copied ${labelEn}`, lang), 'success');
    } catch {
      pushToast(bi('无法访问剪贴板', 'Clipboard unavailable', lang), 'warning');
    }
  };

  const applyVisualCron = (next: VisualCronState) => {
    setVisualCron(next);
    const nextCron = buildCronFromVisual(next);
    setCron(nextCron);
    setCronError(isValidCronExpression(nextCron) ? null : bi('Cron 表达式无效', 'Invalid cron expression', lang));
  };

  const handleCronInputChange = (value: string) => {
    setCron(value);
    setVisualCron(parseCronToVisual(value));
    setCronError(isValidCronExpression(value) ? null : bi('Cron 表达式无效', 'Invalid cron expression', lang));
  };

  const handleVisualFrequencyChange = (frequency: VisualCronFrequency) => {
    const next: VisualCronState =
      frequency === 'custom'
        ? { ...visualCron, frequency, customCron: cron }
        : {
            ...visualCron,
            frequency,
            minute: frequency === 'interval' ? 0 : visualCron.minute,
            weekdays:
              frequency === 'weekly' && visualCron.weekdays.length === 0 ? [1] : visualCron.weekdays,
            dayOfMonth: Math.min(31, Math.max(1, visualCron.dayOfMonth || 1)),
            intervalValue:
              frequency === 'interval'
                ? Math.min(
                    visualCron.intervalUnit === 'hour' ? 23 : 59,
                    Math.max(1, visualCron.intervalValue || 15),
                  )
                : visualCron.intervalValue,
          };
    applyVisualCron(next);
  };

  const updateVisualCron = (patch: Partial<VisualCronState>) => {
    applyVisualCron({ ...visualCron, ...patch });
  };

  const openCreateForm = () => {
    setFormMode('create');
    setEditingId(null);
    setName('');
    setTriggerType('cron');
    setCron('0 9 * * *');
    setVisualCron(parseCronToVisual('0 9 * * *'));
    setCronError(null);
    setEventName('file.changed');
    setUnattendedPolicy('ask');
    setPrompt('');
  };

  const openEditForm = (routine: RoutineItem) => {
    setFormMode('edit');
    setEditingId(routine.id);
    setName(routine.name);
    setTriggerType(resolveRoutineTriggerType(routine));
    const nextCron = resolveRoutineCron(routine) || '0 9 * * *';
    setCron(nextCron);
    setVisualCron(parseCronToVisual(nextCron));
    setCronError(null);
    if (routine.timeZone || routine.schedule?.timeZone) {
      setTimeZone(routine.timeZone || routine.schedule?.timeZone || timeZone);
    }
    const eventVal = routine.eventTrigger?.event;
    if (typeof eventVal === 'string' && eventVal.trim()) {
      setEventName(eventVal.trim());
    }
    setUnattendedPolicy(normalizeRoutineUnattendedPolicy(routine.unattendedPolicy));
    setPrompt(routine.prompt);
  };

  const handleSubmitForm = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !prompt.trim()) return;
    if (triggerType === 'cron' && !isValidCronExpression(cron)) {
      setCronError(bi('Cron 表达式无效', 'Invalid cron expression', lang));
      return;
    }
    setSaving(true);
    try {
      const normalizedCron =
        triggerType === 'cron' ? normalizeCronMacro(cron.trim() || '0 9 * * *') : '';
      const payload = {
        name: name.trim(),
        triggerType: triggerType as 'cron' | 'webhook' | 'event' | 'manual',
        ...(triggerType === 'cron' ? { cron: normalizedCron, timeZone } : { cron: '' }),
        ...(triggerType === 'event' ? { eventTrigger: { event: eventName } } : {}),
        unattendedPolicy,
        prompt: prompt.trim(),
        schedule:
          triggerType === 'webhook'
            ? { kind: 'webhook' as const }
            : triggerType === 'event'
              ? { kind: 'event' as const }
              : triggerType === 'manual'
                ? { kind: 'manual' as const }
                : { kind: 'cron' as const, cron: normalizedCron, timeZone },
      };

      if (formMode === 'edit' && editingId) {
        const updated = await api.updateAgentAutomation(agentId, editingId, payload);
        setRoutines((prev) => prev.map((r) => (r.id === editingId ? updated : r)));
        setSelectedId(updated.id);
        setFormMode('closed');
        pushToast(bi('例行任务已更新', 'Routine updated', lang), 'success');
      } else {
        const created = await api.createAgentAutomation(agentId, {
          ...payload,
          enabled: true,
        });
        setRoutines((prev) => (prev.some((r) => r.id === created.id) ? prev : [...prev, created]));
        setFormMode('closed');
        if (resolveRoutineTriggerType(created) === 'webhook' || triggerType === 'webhook') {
          setSelectedId(created.id);
        }
        pushToast(bi('例行任务已创建', 'Routine created', lang), 'success');
      }
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Failed', 'danger');
    } finally {
      setSaving(false);
    }
  };

  const renderForm = () => (
    <form
      data-testid="routine-form"
      onSubmit={handleSubmitForm}
      className="p-3.5 rounded-[14px] bg-[var(--rok-bg-surface-2)]/75 border border-[var(--rok-border-subtle)] space-y-2.5"
    >
      <input
        type="text"
        required
        autoFocus
        data-testid="routine-name-input"
        value={name}
        onChange={(e) => setName(e.target.value)}
        placeholder={bi('任务名称', 'Routine name', lang)}
        className="w-full h-9 px-3 rounded-lg bg-[var(--rok-bg-card)] text-[13px] outline-none"
      />

      {/* Trigger type toggle: 定时 / Webhook / 事件 / 手动 */}
      <div className="grid grid-cols-4 gap-1 p-1 rounded-[10px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)]">
        <button
          type="button"
          data-testid="routine-trigger-cron"
          onClick={() => setTriggerType('cron')}
          className={`h-7 rounded-[7px] text-[11.5px] font-semibold flex items-center justify-center gap-1 cursor-pointer transition ${
            triggerType === 'cron'
              ? 'bg-[var(--rok-accent)] text-[var(--rok-accent-text)]'
              : 'text-[var(--rok-text-secondary)] hover:text-[var(--rok-text-primary)]'
          }`}
        >
          <Clock className="w-3 h-3" />
          <span>{bi('定时', 'Cron', lang)}</span>
        </button>
        <button
          type="button"
          data-testid="routine-trigger-webhook"
          onClick={() => setTriggerType('webhook')}
          className={`h-7 rounded-[7px] text-[11.5px] font-semibold flex items-center justify-center gap-1 cursor-pointer transition ${
            triggerType === 'webhook'
              ? 'bg-[var(--rok-accent)] text-[var(--rok-accent-text)]'
              : 'text-[var(--rok-text-secondary)] hover:text-[var(--rok-text-primary)]'
          }`}
        >
          <Globe className="w-3 h-3" />
          <span>Webhook</span>
        </button>
        <button
          type="button"
          data-testid="routine-trigger-event"
          onClick={() => setTriggerType('event')}
          className={`h-7 rounded-[7px] text-[11.5px] font-semibold flex items-center justify-center gap-1 cursor-pointer transition ${
            triggerType === 'event'
              ? 'bg-[var(--rok-accent)] text-[var(--rok-accent-text)]'
              : 'text-[var(--rok-text-secondary)] hover:text-[var(--rok-text-primary)]'
          }`}
        >
          <span>{bi('事件', 'Event', lang)}</span>
        </button>
        <button
          type="button"
          data-testid="routine-trigger-manual"
          onClick={() => setTriggerType('manual')}
          className={`h-7 rounded-[7px] text-[11.5px] font-semibold flex items-center justify-center gap-1 cursor-pointer transition ${
            triggerType === 'manual'
              ? 'bg-[var(--rok-accent)] text-[var(--rok-accent-text)]'
              : 'text-[var(--rok-text-secondary)] hover:text-[var(--rok-text-primary)]'
          }`}
        >
          <span>{bi('手动', 'Manual', lang)}</span>
        </button>
      </div>

      {triggerType === 'cron' && (
        <div className="space-y-2">
          <div className="flex flex-wrap gap-1">
            {CRON_VISUAL_PRESETS.map((preset) => (
              <button
                key={preset.cron}
                type="button"
                data-testid={`routine-cron-preset-${preset.cron}`}
                onClick={() => handleCronInputChange(preset.cron)}
                className={`h-6 px-2 rounded-full text-[11px] font-medium cursor-pointer ${
                  cron.trim() === preset.cron
                    ? 'bg-[var(--rok-accent)] text-[var(--rok-accent-text)]'
                    : 'bg-[var(--rok-bg-card)] text-[var(--rok-text-secondary)]'
                }`}
              >
                {bi(preset.labelZh, preset.labelEn, lang)}
              </button>
            ))}
          </div>

          <div className="space-y-2 p-2.5 rounded-[10px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)]">
            <div className="text-[11px] font-semibold text-[var(--rok-text-muted)]">
              {bi('可视化计划构建器', 'Visual Schedule Builder', lang)}
            </div>
            <div className="flex flex-wrap gap-1">
              {ROUTINE_VISUAL_FREQUENCIES.map((item) => {
                const active = visualCron.frequency === item.key;
                return (
                  <button
                    key={item.key}
                    type="button"
                    data-testid={`routine-visual-freq-${item.key}`}
                    aria-pressed={active}
                    onClick={() => handleVisualFrequencyChange(item.key)}
                    className={`h-6 px-2 rounded-full text-[11px] font-medium cursor-pointer ${
                      active
                        ? 'bg-[var(--rok-accent)] text-[var(--rok-accent-text)]'
                        : 'bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)]'
                    }`}
                  >
                    {bi(item.zh, item.en, lang)}
                  </button>
                );
              })}
            </div>

            {visualCron.frequency === 'hourly' && (
              <label className="flex items-center gap-2 text-[11.5px] text-[var(--rok-text-secondary)]">
                <span>{bi('分钟', 'Minute', lang)}</span>
                <input
                  type="number"
                  min={0}
                  max={59}
                  data-testid="routine-visual-minute"
                  value={visualCron.minute}
                  onChange={(e) => {
                    const n = Number(e.target.value);
                    if (!Number.isFinite(n)) return;
                    updateVisualCron({ minute: Math.max(0, Math.min(59, Math.trunc(n))) });
                  }}
                  className="w-16 h-7 px-2 rounded-md bg-[var(--rok-bg-surface-2)] text-[12px] font-mono outline-none"
                />
              </label>
            )}

            {(visualCron.frequency === 'daily' ||
              visualCron.frequency === 'weekdays' ||
              visualCron.frequency === 'weekly' ||
              visualCron.frequency === 'monthly') && (
              <div className="space-y-2">
                {visualCron.frequency === 'weekly' && (
                  <div className="flex flex-wrap gap-1">
                    {ROUTINE_WEEKDAY_ORDER.map((day) => {
                      const active = visualCron.weekdays.includes(day);
                      return (
                        <button
                          key={day}
                          type="button"
                          data-testid={`routine-visual-weekday-${day}`}
                          aria-pressed={active}
                          onClick={() => {
                            if (active && visualCron.weekdays.length <= 1) return;
                            const nextDays = active
                              ? visualCron.weekdays.filter((d) => d !== day)
                              : [...visualCron.weekdays, day].sort((a, b) => a - b);
                            updateVisualCron({ weekdays: nextDays });
                          }}
                          className={`h-6 min-w-6 px-1.5 rounded-full text-[11px] font-semibold cursor-pointer ${
                            active
                              ? 'bg-[var(--rok-accent)] text-[var(--rok-accent-text)]'
                              : 'bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)]'
                          }`}
                        >
                          {bi(ROUTINE_WEEKDAY_ZH[day] ?? String(day), ROUTINE_WEEKDAY_EN[day] ?? String(day), lang)}
                        </button>
                      );
                    })}
                  </div>
                )}
                {visualCron.frequency === 'monthly' && (
                  <label className="flex items-center gap-2 text-[11.5px] text-[var(--rok-text-secondary)]">
                    <span>{bi('每月第几日', 'Day of month', lang)}</span>
                    <select
                      data-testid="routine-visual-dom"
                      value={visualCron.dayOfMonth}
                      onChange={(e) => {
                        const n = Number(e.target.value);
                        if (!Number.isFinite(n)) return;
                        updateVisualCron({ dayOfMonth: Math.max(1, Math.min(31, Math.trunc(n))) });
                      }}
                      className="h-7 px-2 rounded-md bg-[var(--rok-bg-surface-2)] text-[12px] outline-none"
                    >
                      {Array.from({ length: 31 }, (_, idx) => idx + 1).map((d) => (
                        <option key={d} value={d}>
                          {d}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                <label className="flex items-center gap-2 text-[11.5px] text-[var(--rok-text-secondary)]">
                  <span>{bi('时间', 'Time', lang)}</span>
                  <input
                    type="time"
                    data-testid="routine-visual-time"
                    value={visualTimeValue(visualCron.hour, visualCron.minute)}
                    onChange={(e) => {
                      const parsed = parseVisualTimeValue(e.target.value);
                      if (!parsed) return;
                      updateVisualCron({ hour: parsed.hour, minute: parsed.minute });
                    }}
                    className="h-7 px-2 rounded-md bg-[var(--rok-bg-surface-2)] text-[12px] font-mono outline-none"
                  />
                </label>
              </div>
            )}

            {visualCron.frequency === 'interval' && (
              <div className="flex flex-wrap items-center gap-2 text-[11.5px] text-[var(--rok-text-secondary)]">
                <span>{bi('每', 'Every', lang)}</span>
                <input
                  type="number"
                  min={1}
                  max={visualCron.intervalUnit === 'hour' ? 23 : 59}
                  data-testid="routine-visual-interval-value"
                  value={visualCron.intervalValue}
                  onChange={(e) => {
                    const n = Number(e.target.value);
                    if (!Number.isFinite(n)) return;
                    const max = visualCron.intervalUnit === 'hour' ? 23 : 59;
                    updateVisualCron({ intervalValue: Math.max(1, Math.min(max, Math.trunc(n))) });
                  }}
                  className="w-16 h-7 px-2 rounded-md bg-[var(--rok-bg-surface-2)] text-[12px] font-mono outline-none"
                />
                <div className="flex gap-1">
                  <button
                    type="button"
                    data-testid="routine-visual-interval-minute"
                    onClick={() =>
                      updateVisualCron({
                        intervalUnit: 'minute',
                        intervalValue: Math.max(1, Math.min(59, visualCron.intervalValue)),
                      })
                    }
                    className={`h-6 px-2 rounded-full text-[11px] font-medium cursor-pointer ${
                      visualCron.intervalUnit === 'minute'
                        ? 'bg-[var(--rok-accent)] text-[var(--rok-accent-text)]'
                        : 'bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)]'
                    }`}
                  >
                    {bi('分钟', 'Minutes', lang)}
                  </button>
                  <button
                    type="button"
                    data-testid="routine-visual-interval-hour"
                    onClick={() =>
                      updateVisualCron({
                        intervalUnit: 'hour',
                        intervalValue: Math.max(1, Math.min(23, visualCron.intervalValue)),
                      })
                    }
                    className={`h-6 px-2 rounded-full text-[11px] font-medium cursor-pointer ${
                      visualCron.intervalUnit === 'hour'
                        ? 'bg-[var(--rok-accent)] text-[var(--rok-accent-text)]'
                        : 'bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)]'
                    }`}
                  >
                    {bi('小时', 'Hours', lang)}
                  </button>
                </div>
              </div>
            )}

            {visualCron.frequency === 'custom' && (
              <div className="text-[11px] text-[var(--rok-text-muted)]">
                {bi('复杂表达式请直接在下方高级 Cron 输入框中编辑。', 'Edit complex expressions in Advanced Cron below.', lang)}
              </div>
            )}

            {isValidCronExpression(cron) && !cronError ? (
              <div
                data-testid="routine-cron-preview"
                className="text-[11.5px] text-[var(--rok-text-secondary)]"
              >
                {bi('将在：', 'Runs: ', lang)}
                <span className="font-semibold text-[var(--rok-text-primary)]">
                  {formatCronSchedule(cron, lang)}
                </span>
                {bi(' 执行', '', lang)}
              </div>
            ) : (
              <div
                data-testid="routine-cron-error"
                className="text-[11.5px] text-[var(--rok-danger)]"
              >
                {cronError || bi('Cron 表达式无效', 'Invalid cron expression', lang)}
              </div>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
            <label className="space-y-1">
              <span className="text-[10.5px] text-[var(--rok-text-muted)]">
                {bi('高级：Cron 表达式', 'Advanced: Cron expression', lang)}
              </span>
              <input
                type="text"
                data-testid="routine-cron-input"
                value={cron}
                onChange={(e) => handleCronInputChange(e.target.value)}
                placeholder="0 9 * * *"
                className="w-full h-9 px-3 rounded-lg bg-[var(--rok-bg-card)] text-[13px] font-mono outline-none"
              />
            </label>
            <label className="space-y-1">
              <span className="text-[10.5px] text-[var(--rok-text-muted)]">
                {bi('时区', 'Time zone', lang)}
              </span>
              <RokBotSelect
                size="sm"
                testId="routine-tz-select"
                value={timeZone}
                options={Array.from(new Set([timeZone, ...ROUTINE_TIMEZONES])).map((tz) => ({ value: tz, label: tz }))}
                onChange={(val) => setTimeZone(val)}
                className="w-full h-9 bg-[var(--rok-bg-card)]"
              />
            </label>
          </div>
        </div>
      )}

      {triggerType === 'event' && (
        <RokBotSelect
          size="sm"
          testId="routine-event-select"
          value={eventName}
          options={[
            { value: 'file.changed', label: bi('文件变更时 (file.changed)', 'On file change (file.changed)', lang) },
            { value: 'message.mentioned', label: bi('被 @ 提及时 (message.mentioned)', 'On mention (message.mentioned)', lang) },
            { value: 'task.completed', label: bi('后台任务完成时 (task.completed)', 'On task completion (task.completed)', lang) },
          ]}
          onChange={(val) => setEventName(val)}
          className="w-full h-9 bg-[var(--rok-bg-card)]"
        />
      )}

      <div className="space-y-1.5">
        <span className="text-[10.5px] font-medium text-[var(--rok-text-muted)]">
          {bi('无人值守审批策略', 'Unattended Approval Policy', lang)}
        </span>
        <RokBotSelect
          size="sm"
          testId="routine-unattended-policy-select"
          value={unattendedPolicy}
          options={[
            {
              value: 'ask',
              label: bi(ROUTINE_UNATTENDED_POLICY_META.ask.labelZh, ROUTINE_UNATTENDED_POLICY_META.ask.labelEn, lang),
            },
            {
              value: 'allow-read-only',
              label: bi(
                ROUTINE_UNATTENDED_POLICY_META['allow-read-only'].labelZh,
                ROUTINE_UNATTENDED_POLICY_META['allow-read-only'].labelEn,
                lang,
              ),
            },
            {
              value: 'skip',
              label: bi(ROUTINE_UNATTENDED_POLICY_META.skip.labelZh, ROUTINE_UNATTENDED_POLICY_META.skip.labelEn, lang),
            },
            {
              value: 'allow-all',
              label: bi(
                getRoutineUnattendedPolicyMeta('allow-all', isAdmin).labelZh,
                getRoutineUnattendedPolicyMeta('allow-all', isAdmin).labelEn,
                lang,
              ),
            },
          ]}
          onChange={(val) => setUnattendedPolicy(normalizeRoutineUnattendedPolicy(val))}
          className="w-full h-9 bg-[var(--rok-bg-card)]"
        />
        <p className="text-[11px] text-[var(--rok-text-muted)] m-0">
          {bi(
            getRoutineUnattendedPolicyMeta(unattendedPolicy, isAdmin).descZh,
            getRoutineUnattendedPolicyMeta(unattendedPolicy, isAdmin).descEn,
            lang,
          )}
        </p>
        {unattendedPolicy === 'allow-all' && (
          <div
            data-testid="routine-unattended-policy-risk-warning"
            className="px-2.5 py-2 rounded-lg bg-amber-500/12 border border-amber-500/35 text-amber-800 dark:text-amber-200 flex items-start gap-2 text-[11px]"
          >
            <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
            <span>
              {!isAdmin
                ? bi(
                    '提示：无人值守期间将自动放行你个人的非特权连接器/MCP 与常规内置工具。以下排除项仍需人工审批（不会自动放行）：Bot 电脑/沙盒/桌面自动化（box_*、await_shell、send_file、computer_*、cua_*、acp_*、oasis_*）、管理员共享连接器、Host 级全局插件写操作，以及角色禁用工具（如 message_agent）。',
                    'Note: Your personal non-privileged connectors/MCP and standard built-in tools will run without manual approval during unattended runs. Exclusions still requiring approval: Bot computer/sandbox/desktop automation (box_*, await_shell, send_file, computer_*, cua_*, acp_*, oasis_*), admin-shared connectors, Host global plugin write actions, and role-denied tools (e.g. message_agent).',
                    lang,
                  )
                : bi(
                    '高危选项：allow-all 会在无人值守期间自动放行全部需审批的工具与命令，请仅在可信任务中开启（不放开角色禁用工具如 message_agent）。',
                    'High risk: allow-all auto-approves all gated tools and commands during unattended runs. Enable only for trusted routines (role-denied tools like message_agent remain blocked).',
                    lang,
                  )}
            </span>
          </div>
        )}
      </div>

      <textarea
        rows={3}
        required
        data-testid="routine-prompt-input"
        value={prompt}
        onChange={(e) => setPrompt(e.target.value)}
        placeholder={bi('指令提示词…', 'Instructions…', lang)}
        className="w-full p-2.5 rounded-lg bg-[var(--rok-bg-card)] text-[13px] outline-none"
      />

      <div className="flex justify-end gap-2">
        <button
          type="button"
          onClick={() => setFormMode('closed')}
          className="h-7 px-3 rounded-full bg-[var(--rok-bg-card)] text-xs cursor-pointer"
        >
          {bi('取消', 'Cancel', lang)}
        </button>
        <button
          type="submit"
          data-testid="routine-submit-btn"
          disabled={
            saving ||
            !name.trim() ||
            !prompt.trim() ||
            (triggerType === 'cron' && !isValidCronExpression(cron))
          }
          className="h-7 px-3.5 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-xs font-semibold disabled:opacity-50 cursor-pointer"
        >
          {saving ? bi('保存中…', 'Saving…', lang) : bi('保存', 'Save', lang)}
        </button>
      </div>
    </form>
  );

  // 1:1 RoutineDetail view
  if (selectedRoutine && formMode === 'closed') {
    const isWebhook = selectedTriggerType === 'webhook';
    const resolvedWebhookId = webhookCred?.webhookId || selectedRoutine.webhook?.id || '';
    const rawUrl = webhookCred?.url || webhookCred?.webhookUrl || (selectedRoutine.webhook?.id ? `/webhooks/trigger/${selectedRoutine.webhook.id}` : '');
    const fullUrl = rawUrl ? resolveGatewayFullUrl(rawUrl) : '';
    const secretVal = webhookCred?.secret || webhookCred?.key || '';
    const configuredTokenHeader = webhookCred?.inboundTokenHeader;
    const configuredSignatureHeader = webhookCred?.inboundSignatureHeader;
    const supportsInboundHeaders = configuredTokenHeader !== undefined || configuredSignatureHeader !== undefined;
    const signatureOnly = !configuredTokenHeader && Boolean(configuredSignatureHeader);
    const authHeaderField = signatureOnly ? 'inboundSignatureHeader' : 'inboundTokenHeader';
    const savedAuthHeader = webhookCred?.[authHeaderField] || '';
    const authHeaderName = inboundAuthHeader.trim();
    const authSettingsChanged = authHeaderName.toLowerCase() !== savedAuthHeader.toLowerCase();
    const tokenPrefix = configuredTokenHeader && configuredTokenHeader.toLowerCase() !== 'authorization'
      ? `${configuredTokenHeader}: `
      : 'Authorization: Bearer ';
    const signatureExample = !configuredTokenHeader && configuredSignatureHeader
      ? `${configuredSignatureHeader}: sha256=<HMAC>`
      : '';
    const headerVal = signatureExample || webhookCred?.header || (secretVal ? tokenPrefix + secretVal : '');
    const maskedSecret = secretVal ? '••••••••••••••••••••••••' : '••••••••';
    const maskedHeader = signatureExample || tokenPrefix + (secretVal ? '••••••••••••' : '••••••••');

    return (
      <div data-testid="routine-detail" className="space-y-3.5">
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            data-testid="routine-detail-back-btn"
            onClick={() => setSelectedId(null)}
            className="flex items-center gap-1 text-[14px] font-semibold text-[var(--rok-text-primary)] hover:opacity-80 min-w-0 cursor-pointer"
          >
            <ChevronLeft className="w-4 h-4 shrink-0" />
            <span className="truncate">{selectedRoutine.name}</span>
          </button>
          <div className="flex items-center gap-1.5 shrink-0">
            <span
              data-testid="routine-detail-policy-badge"
              className="px-2 py-0.5 rounded-full text-[11px] font-medium bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)]"
            >
              {selectedRoutine.unattendedPolicy ?? 'ask'}
            </span>
            <span
              className={`shrink-0 px-2 py-0.5 rounded-full text-[11px] font-semibold ${
                selectedRoutine.enabled
                  ? 'bg-[var(--rok-success)]/12 text-[var(--rok-success)]'
                  : 'bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-muted)]'
              }`}
            >
              {selectedRoutine.enabled ? bi('运行中', 'Active', lang) : bi('已暂停', 'Paused', lang)}
            </span>
          </div>
        </div>

        {/* 指令 */}
        <div className="p-3.5 rounded-[14px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] space-y-1.5">
          <div className="text-[11.5px] font-semibold text-[var(--rok-text-muted)]">
            {bi('指令', 'Instructions', lang)}
          </div>
          <p className="text-[13.5px] leading-relaxed text-[var(--rok-text-primary)] whitespace-pre-wrap m-0">
            {selectedRoutine.prompt}
          </p>
        </div>

        {/* 何时运行 */}
        {(() => {
          const detailTriggerType: RoutineTriggerKind = selectedTriggerType ?? 'cron';
          const detailCron = resolveRoutineCron(selectedRoutine) || '0 9 * * *';
          const detailTz = resolveRoutineTimeZone(selectedRoutine);
          const detailNextAt = selectedRoutine.nextRunAtMs;
          const detailNextFull =
            detailTriggerType === 'cron' && selectedRoutine.enabled && detailNextAt
              ? formatNextRunFullTime(detailNextAt, lang, { timeZone: detailTz || undefined })
              : '';
          const detailPrimary = formatRoutineTriggerSummary(
            {
              triggerType: detailTriggerType,
              cron: detailCron,
              schedule: selectedRoutine.schedule,
              triggerDescription: selectedRoutine.triggerDescription,
              eventTrigger: selectedRoutine.eventTrigger,
            },
            lang,
          );
          return (
            <div
              data-testid="routine-when-card"
              className="p-3.5 rounded-[14px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] space-y-1.5"
            >
              <div className="text-[11.5px] font-semibold text-[var(--rok-text-muted)]">
                {bi('何时运行', 'When it runs', lang)}
              </div>
              <div className="flex items-center gap-2 text-[13.5px] text-[var(--rok-text-primary)]">
                {detailTriggerType === 'webhook' ? (
                  <Globe className="w-4 h-4 text-[var(--rok-text-primary)] shrink-0" />
                ) : detailTriggerType === 'event' ? (
                  <Zap className="w-4 h-4 text-[var(--rok-text-secondary)] shrink-0" />
                ) : detailTriggerType === 'manual' ? (
                  <Hand className="w-4 h-4 text-[var(--rok-text-secondary)] shrink-0" />
                ) : (
                  <Clock className="w-4 h-4 text-[var(--rok-text-secondary)] shrink-0" />
                )}
                <span data-testid="routine-when-primary" className="font-semibold">
                  {detailPrimary}
                </span>
              </div>
              {detailNextFull && (
                <div
                  data-testid="routine-detail-next-run"
                  className="text-[12px] text-[var(--rok-text-secondary)]"
                >
                  {bi(`下次运行：${detailNextFull}`, `Next run: ${detailNextFull}`, lang)}
                </div>
              )}
              {detailTriggerType === 'cron' && (
                <div
                  data-testid="routine-detail-meta"
                  className="text-[11px] text-[var(--rok-text-muted)] break-all"
                >
                  {bi(
                    `时区：${detailTz || browserTimeZone() || '本地'} · Cron: ${detailCron}`,
                    `Time zone: ${detailTz || browserTimeZone() || 'Local'} · Cron: ${detailCron}`,
                    lang,
                  )}
                </div>
              )}
            </div>
          );
        })()}

        {/* 无人值守审批策略 */}
        {(() => {
          const detailPolicy = normalizeRoutineUnattendedPolicy(selectedRoutine.unattendedPolicy);
          const policyMeta = getRoutineUnattendedPolicyMeta(detailPolicy, isAdmin);
          return (
            <div
              data-testid="routine-detail-policy-card"
              className="p-3.5 rounded-[14px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] space-y-1.5"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11.5px] font-semibold text-[var(--rok-text-muted)]">
                  {bi('无人值守审批策略', 'Unattended Approval Policy', lang)}
                </span>
                <button
                  type="button"
                  data-testid="routine-detail-policy-edit-btn"
                  onClick={() => openEditForm(selectedRoutine)}
                  className="text-[11px] font-semibold text-[var(--rok-text-secondary)] hover:text-[var(--rok-text-primary)] cursor-pointer"
                >
                  {bi('修改', 'Edit', lang)}
                </button>
              </div>
              <div className="text-[13.5px] font-semibold text-[var(--rok-text-primary)]">
                {bi(policyMeta.labelZh, policyMeta.labelEn, lang)}
              </div>
              <p className="text-[12px] text-[var(--rok-text-secondary)] m-0">
                {bi(policyMeta.descZh, policyMeta.descEn, lang)}
              </p>
              {detailPolicy === 'allow-all' && (
                <div className="px-2.5 py-1.5 rounded-lg bg-amber-500/12 border border-amber-500/35 text-amber-800 dark:text-amber-200 flex items-start gap-2 text-[11px]">
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                  <span>
                    {isAdmin
                      ? bi(
                          '高危选项：运行期间将自动放行全部需审批操作。',
                          'High risk: automatically approves all gated actions during unattended runs.',
                          lang,
                        )
                      : bi(
                          '仅自动放行你个人的非特权连接器/MCP 与常规工具；Bot 电脑/桌面自动化、管理员共享连接器与 Host 级插件写操作仍需人工审批。',
                          'Auto-allows your personal non-privileged connectors/MCP and standard tools only; Bot computer/desktop automation, admin-shared connectors, and Host plugin write actions still require approval.',
                          lang,
                        )}
                  </span>
                </div>
              )}
            </div>
          );
        })()}

        {/* Conditional Webhook card ONLY when triggerType === 'webhook' */}
        {isWebhook && (
          <div
            data-testid="routine-webhook-card"
            className="p-3.5 rounded-[14px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] space-y-3"
          >
            <div className="text-[12.5px] font-bold text-[var(--rok-text-primary)]">Webhook</div>

            {credLoading ? (
              <div className="text-xs text-[var(--rok-text-muted)]">
                {bi('加载 Webhook 凭据…', 'Loading webhook credentials…', lang)}
              </div>
            ) : (
              <>
                {/* POST 到 */}
                <div className="space-y-1">
                  <div className="text-[11.5px] font-medium text-[var(--rok-text-muted)]">
                    {bi('POST 到', 'POST to', lang)}
                  </div>
                  <div className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-[var(--rok-bg-surface-2)]/70 text-[11.5px]">
                    <code
                      data-testid="routine-webhook-url"
                      className="flex-1 font-mono truncate text-[var(--rok-text-primary)]"
                    >
                      {fullUrl || '—'}
                    </code>
                    {fullUrl && (
                      <button
                        type="button"
                        data-testid="routine-webhook-copy-url"
                        data-copied={copiedKey === 'wh-url' ? 'true' : 'false'}
                        onClick={() => void copyText('wh-url', fullUrl, '触发地址', 'URL')}
                        className={`h-6 px-1.5 rounded-md flex items-center justify-center gap-1 shrink-0 cursor-pointer transition-all ${
                          copiedKey === 'wh-url'
                            ? 'bg-[var(--rok-success)]/15 text-[var(--rok-success)] font-semibold text-[11px]'
                            : 'hover:bg-[var(--rok-bg-card)] text-[var(--rok-text-secondary)]'
                        }`}
                        aria-label={bi('复制地址', 'Copy URL', lang)}
                      >
                        {copiedKey === 'wh-url' ? (
                          <>
                            <Check className="w-3 h-3" />
                            <span>{bi('已复制 ✓', 'Copied ✓', lang)}</span>
                          </>
                        ) : (
                          <Copy className="w-3.5 h-3.5" />
                        )}
                      </button>
                    )}
                  </div>
                </div>

                {/* 密钥 */}
                <div className="space-y-1">
                  <div className="text-[11.5px] font-medium text-[var(--rok-text-muted)]">
                    {bi('密钥', 'Secret', lang)}
                  </div>
                  <div className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-[var(--rok-bg-surface-2)]/70 text-[11.5px]">
                    <code
                      data-testid="routine-webhook-secret"
                      className="flex-1 font-mono truncate text-[var(--rok-text-primary)]"
                    >
                      {showSecret ? secretVal || '—' : maskedSecret}
                    </code>
                    <button
                      type="button"
                      data-testid="routine-webhook-toggle-secret"
                      onClick={() => setShowSecret((v) => !v)}
                      className="w-6 h-6 rounded hover:bg-[var(--rok-bg-card)] text-[var(--rok-text-secondary)] flex items-center justify-center shrink-0 cursor-pointer"
                      aria-label={showSecret ? bi('隐藏密钥', 'Hide secret', lang) : bi('显示密钥', 'Show secret', lang)}
                    >
                      {showSecret ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                    </button>
                    {secretVal && (
                      <button
                        type="button"
                        data-testid="routine-webhook-copy-secret"
                        data-copied={copiedKey === 'wh-secret' ? 'true' : 'false'}
                        onClick={() => void copyText('wh-secret', secretVal, '密钥', 'secret')}
                        className={`h-6 px-1.5 rounded-md flex items-center justify-center gap-1 shrink-0 cursor-pointer transition-all ${
                          copiedKey === 'wh-secret'
                            ? 'bg-[var(--rok-success)]/15 text-[var(--rok-success)] font-semibold text-[11px]'
                            : 'hover:bg-[var(--rok-bg-card)] text-[var(--rok-text-secondary)]'
                        }`}
                        aria-label={bi('复制密钥', 'Copy secret', lang)}
                      >
                        {copiedKey === 'wh-secret' ? (
                          <>
                            <Check className="w-3 h-3" />
                            <span>{bi('已复制 ✓', 'Copied ✓', lang)}</span>
                          </>
                        ) : (
                          <Copy className="w-3.5 h-3.5" />
                        )}
                      </button>
                    )}
                    <button
                      type="button"
                      data-testid="routine-webhook-rotate-secret"
                      disabled={webhookRotating}
                      onClick={() => {
                        setWebhookRotating(true);
                        void api
                          .updateAutomationWebhook(selectedRoutine.id, { rotateSecret: true })
                          .then((next) => {
                            setWebhookCred(next);
                            setShowSecret(true);
                            pushToast(bi('Webhook 密钥已轮换', 'Webhook secret rotated', lang), 'success');
                          })
                          .catch((err) => pushToast(err instanceof Error ? err.message : String(err), 'danger'))
                          .finally(() => setWebhookRotating(false));
                      }}
                      title={bi('轮换密钥', 'Rotate secret', lang)}
                      className="h-6 px-1.5 rounded-md hover:bg-[var(--rok-bg-card)] text-[var(--rok-text-secondary)] inline-flex items-center gap-1 text-[11px] shrink-0 cursor-pointer disabled:opacity-50"
                    >
                      <RefreshCw className={`w-3 h-3 ${webhookRotating ? 'animate-spin' : ''}`} />
                      <span>{bi('轮换', 'Rotate', lang)}</span>
                    </button>
                  </div>
                </div>

                <div className="pt-2 border-t border-[var(--rok-border-subtle)] space-y-2.5">
                  {supportsInboundHeaders && (
                    <div className="space-y-1">
                      <label className="block space-y-1 text-[11.5px] font-medium text-[var(--rok-text-muted)]">
                        <span>{signatureOnly
                          ? bi('自定义入站签名请求头', 'Custom Inbound Signature Header', lang)
                          : bi('自定义入站请求头', 'Custom Inbound Header', lang)}</span>
                        <input
                          type="text"
                          value={inboundAuthHeader}
                          onChange={(e) => setInboundAuthHeader(e.target.value)}
                          placeholder="X-Rokbot-Token"
                          disabled={webhookSaving}
                          className="w-full h-8 px-2.5 rounded-lg bg-[var(--rok-bg-surface-2)]/70 font-mono text-[var(--rok-text-primary)] outline-none"
                        />
                      </label>
                    </div>
                  )}
                  <div className="space-y-1">
                    <label className="block text-[11.5px] font-medium text-[var(--rok-text-muted)]">
                      {bi('回调目标 URL（可选）', 'Outbound Target URL (optional)', lang)}
                    </label>
                    <input
                      type="url"
                      data-testid="routine-webhook-target-url"
                      value={webhookTargetUrl}
                      onChange={(e) => setWebhookTargetUrl(e.target.value)}
                      placeholder="https://example.com/hook"
                      className="w-full h-8 px-2.5 rounded-lg bg-[var(--rok-bg-surface-2)]/70 text-[11.5px] font-mono text-[var(--rok-text-primary)] outline-none"
                    />
                  </div>

                  <div data-testid="routine-webhook-headers-editor" className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[11.5px] font-medium text-[var(--rok-text-muted)]">
                        {bi('出站请求头', 'Outbound Headers', lang)}
                      </span>
                      <button
                        type="button"
                        data-testid="routine-webhook-add-header"
                        disabled={webhookHeaderRows.length >= 20}
                        onClick={() =>
                          setWebhookHeaderRows((prev) => [
                            ...prev,
                            { id: `hdr-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, key: '', value: '' },
                          ])
                        }
                        className="h-6 px-2 rounded-full bg-[var(--rok-bg-surface-2)] hover:bg-[var(--rok-border)] text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer disabled:opacity-40"
                      >
                        <Plus className="w-3 h-3" />
                        <span>{bi('添加请求头', 'Add Header', lang)}</span>
                      </button>
                    </div>
                    {webhookHeaderRows.map((row) => (
                      <div key={row.id} className="flex items-center gap-1.5">
                        <input
                          type="text"
                          value={row.key}
                          onChange={(e) =>
                            setWebhookHeaderRows((prev) =>
                              prev.map((r) => (r.id === row.id ? { ...r, key: e.target.value } : r)),
                            )
                          }
                          placeholder="X-Custom-Header"
                          className="w-[42%] h-7 px-2 rounded-lg bg-[var(--rok-bg-surface-2)]/70 text-[11px] font-mono outline-none"
                        />
                        <input
                          type="text"
                          value={row.value}
                          onChange={(e) =>
                            setWebhookHeaderRows((prev) =>
                              prev.map((r) => (r.id === row.id ? { ...r, value: e.target.value } : r)),
                            )
                          }
                          placeholder="value"
                          className="flex-1 min-w-0 h-7 px-2 rounded-lg bg-[var(--rok-bg-surface-2)]/70 text-[11px] font-mono outline-none"
                        />
                        <button
                          type="button"
                          aria-label={bi('删除请求头', 'Remove header', lang)}
                          onClick={() => setWebhookHeaderRows((prev) => prev.filter((r) => r.id !== row.id))}
                          className="w-6 h-6 rounded hover:bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-muted)] flex items-center justify-center shrink-0 cursor-pointer"
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      </div>
                    ))}
                  </div>

                  <div className="flex justify-end">
                    <button
                      type="button"
                      data-testid="routine-webhook-save-config"
                      disabled={webhookSaving}
                      onClick={() => {
                        const headers: Record<string, string> = {};
                        for (const r of webhookHeaderRows) {
                          const k = r.key.trim();
                          if (k) headers[k] = r.value;
                        }
                        setWebhookSaving(true);
                        void api
                          .updateAutomationWebhook(selectedRoutine.id, {
                            targetUrl: webhookTargetUrl.trim(),
                            headers,
                            ...(supportsInboundHeaders && authSettingsChanged ? {
                              [authHeaderField]: authHeaderName || null,
                            } : {}),
                          })
                          .then((next) => {
                            setWebhookCred(next);
                            setWebhookTargetUrl(typeof next?.targetUrl === 'string' ? next.targetUrl : '');
                            setInboundAuthHeader(next.inboundTokenHeader || next.inboundSignatureHeader || '');
                            pushToast(bi('Webhook 配置已保存', 'Webhook config saved', lang), 'success');
                          })
                          .catch((err) => pushToast(err instanceof Error ? err.message : String(err), 'danger'))
                          .finally(() => setWebhookSaving(false));
                      }}
                      className="h-7 px-3 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-[11.5px] font-semibold inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                    >
                      <Save className="w-3 h-3" />
                      <span>{webhookSaving ? bi('保存中…', 'Saving…', lang) : bi('保存配置', 'Save Config', lang)}</span>
                    </button>
                  </div>
                </div>

                <div className="space-y-1">
                  <div className="text-[11.5px] font-medium text-[var(--rok-text-muted)]">
                    {bi('标头', 'Header', lang)}
                  </div>
                  <div className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-[var(--rok-bg-surface-2)]/70 text-[11.5px]">
                    <code
                      data-testid="routine-webhook-header"
                      className="flex-1 font-mono truncate text-[var(--rok-text-primary)]"
                    >
                      {showHeader ? headerVal || '—' : maskedHeader}
                    </code>
                    <button
                      type="button"
                      data-testid="routine-webhook-toggle-header"
                      onClick={() => setShowHeader((v) => !v)}
                      className="w-6 h-6 rounded hover:bg-[var(--rok-bg-card)] text-[var(--rok-text-secondary)] flex items-center justify-center shrink-0 cursor-pointer"
                      aria-label={showHeader ? bi('隐藏标头', 'Hide header', lang) : bi('显示标头', 'Show header', lang)}
                    >
                      {showHeader ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                    </button>
                    {headerVal && (
                      <button
                        type="button"
                        data-testid="routine-webhook-copy-header"
                        data-copied={copiedKey === 'wh-header' ? 'true' : 'false'}
                        onClick={() => void copyText('wh-header', headerVal, '标头', 'header')}
                        className={`h-6 px-1.5 rounded-md flex items-center justify-center gap-1 shrink-0 cursor-pointer transition-all ${
                          copiedKey === 'wh-header'
                            ? 'bg-[var(--rok-success)]/15 text-[var(--rok-success)] font-semibold text-[11px]'
                            : 'hover:bg-[var(--rok-bg-card)] text-[var(--rok-text-secondary)]'
                        }`}
                        aria-label={bi('复制标头', 'Copy header', lang)}
                      >
                        {copiedKey === 'wh-header' ? (
                          <>
                            <Check className="w-3 h-3" />
                            <span>{bi('已复制 ✓', 'Copied ✓', lang)}</span>
                          </>
                        ) : (
                          <Copy className="w-3.5 h-3.5" />
                        )}
                      </button>
                    )}
                  </div>
                </div>

                <p className="text-[11.5px] leading-relaxed text-[var(--rok-text-muted)] m-0">
                  {bi(
                    '发送方使用上面的请求头认证。使用签名时，以此密钥对原始请求体计算 HMAC-SHA256。',
                    'Use the header above to authenticate. For signed requests, use the secret to compute an HMAC-SHA256 over the raw request body.',
                    lang,
                  )}
                </p>

                {resolvedWebhookId && (
                  <div className="pt-2 border-t border-[var(--rok-border-subtle)] space-y-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        data-testid="routine-webhook-test-btn"
                        disabled={testingWebhook}
                        onClick={() => void handleTestWebhook(resolvedWebhookId)}
                        className="h-7 px-3 rounded-full bg-[var(--rok-bg-surface-2)] hover:bg-[var(--rok-border)] text-[var(--rok-text-primary)] text-[11.5px] font-semibold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                      >
                        {testingWebhook ? (
                          <Loader2 className="w-3 h-3 animate-spin" />
                        ) : (
                          <Play className="w-3 h-3" />
                        )}
                        <span>{bi('测试 Webhook', 'Test Webhook', lang)}</span>
                      </button>

                      <button
                        type="button"
                        data-testid="routine-webhook-logs-toggle"
                        aria-expanded={webhookLogsOpen}
                        onClick={() => {
                          const next = !webhookLogsOpen;
                          setWebhookLogsOpen(next);
                          if (next) void loadWebhookLogs(resolvedWebhookId);
                        }}
                        className="h-7 px-3 rounded-full bg-[var(--rok-bg-surface-2)] hover:bg-[var(--rok-border)] text-[var(--rok-text-secondary)] text-[11.5px] font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                      >
                        <span>
                          {bi('投递日志', 'Delivery Logs', lang)}
                          {webhookLogs.length > 0 ? ` (${webhookLogs.length})` : ''}
                        </span>
                        <ChevronDown
                          className={`w-3 h-3 transition-transform ${webhookLogsOpen ? 'rotate-180' : ''}`}
                        />
                      </button>
                    </div>

                    {(webhookTestDelivery || webhookTestError) && (
                      <div
                        data-testid="routine-webhook-test-result"
                        className={`px-2.5 py-1.5 rounded-lg text-[11.5px] flex items-center justify-between gap-2 ${
                          webhookTestDelivery?.ok
                            ? 'bg-[var(--rok-success)]/12 text-[var(--rok-success)]'
                            : 'bg-[var(--rok-danger)]/12 text-[var(--rok-danger)]'
                        }`}
                      >
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span className="font-mono font-semibold shrink-0">
                            {webhookTestStatus !== null
                              ? `HTTP ${webhookTestStatus}`
                              : webhookTestDelivery?.ok
                                ? 'HTTP 200'
                                : 'ERR'}
                          </span>
                          <span className="truncate">
                            {webhookTestError ||
                              webhookTestDelivery?.error ||
                              (webhookTestDelivery?.ok
                                ? bi('投递成功', 'Delivered', lang)
                                : bi('投递失败', 'Failed', lang))}
                          </span>
                        </div>
                        {typeof webhookTestDelivery?.latencyMs === 'number' && (
                          <span className="font-mono text-[10.5px] shrink-0">
                            {webhookTestDelivery.latencyMs}ms
                          </span>
                        )}
                      </div>
                    )}

                    {webhookLogsOpen && (
                      <div
                        data-testid="routine-webhook-logs"
                        className="rounded-lg bg-[var(--rok-bg-surface-2)]/60 border border-[var(--rok-border-subtle)] divide-y divide-[var(--rok-border-subtle)] max-h-56 overflow-y-auto"
                      >
                        {webhookLogsLoading ? (
                          <div className="p-2.5 text-[11.5px] text-[var(--rok-text-muted)]">
                            {bi('加载日志…', 'Loading logs…', lang)}
                          </div>
                        ) : webhookLogs.length === 0 ? (
                          <div className="p-2.5 text-[11.5px] text-[var(--rok-text-muted)]">
                            {bi('暂无投递记录', 'No webhook deliveries yet', lang)}
                          </div>
                        ) : (
                          webhookLogs.map((log) => (
                            <div key={log.id} className="p-2 space-y-1 text-[11px]">
                              <div className="flex items-center justify-between gap-2">
                                <div className="flex items-center gap-1.5">
                                  <span
                                    className={`px-1.5 py-0 rounded font-mono font-semibold ${
                                      log.ok
                                        ? 'bg-[var(--rok-success)]/15 text-[var(--rok-success)]'
                                        : 'bg-[var(--rok-danger)]/15 text-[var(--rok-danger)]'
                                    }`}
                                  >
                                    {log.statusCode}
                                  </span>
                                  {typeof log.latencyMs === 'number' && (
                                    <span className="font-mono text-[var(--rok-text-muted)]">
                                      {log.latencyMs}ms
                                    </span>
                                  )}
                                </div>
                                <span className="text-[10.5px] text-[var(--rok-text-muted)]">
                                  {formatListTime(log.receivedAtMs, lang)}
                                </span>
                              </div>
                              {log.error && (
                                <div className="text-[var(--rok-danger)] truncate">{log.error}</div>
                              )}
                              {log.payloadJson && (
                                <pre className="m-0 p-1.5 rounded bg-[var(--rok-bg-card)] text-[10px] font-mono text-[var(--rok-text-secondary)] overflow-x-auto max-h-16">
                                  {log.payloadJson.slice(0, 240)}
                                </pre>
                              )}
                            </div>
                          ))
                        )}
                      </div>
                    )}
                  </div>
                )}
              </>
            )}
          </div>
        )}

        {testStatus && (
          <div
            data-testid="routine-test-status"
            className={`px-3 py-2 rounded-[10px] text-xs font-medium ${
              testStatus.ok
                ? 'bg-[var(--rok-success)]/12 text-[var(--rok-success)]'
                : 'bg-[var(--rok-danger)]/12 text-[var(--rok-danger)]'
            }`}
          >
            {testStatus.text}
          </div>
        )}

        {/* Bottom action bar: 暂停 / 测试 / 编辑 / 删除 */}
        <div className="grid grid-cols-4 gap-1.5 pt-1">
          <button
            type="button"
            data-testid="routine-action-toggle"
            onClick={() => handleSerializedToggle(selectedRoutine.id, !selectedRoutine.enabled)}
            className="h-9 rounded-[12px] bg-[var(--rok-bg-surface-2)] hover:bg-[var(--rok-border)] text-[12px] font-semibold flex items-center justify-center gap-1 cursor-pointer"
          >
            {selectedRoutine.enabled ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
            <span>{selectedRoutine.enabled ? bi('暂停', 'Pause', lang) : bi('恢复', 'Resume', lang)}</span>
          </button>

          <button
            type="button"
            data-testid="routine-action-test"
            disabled={testingRun}
            onClick={() => void handleTestRoutine(selectedRoutine.id)}
            className="h-9 rounded-[12px] bg-[var(--rok-bg-surface-2)] hover:bg-[var(--rok-border)] text-[12px] font-semibold flex items-center justify-center gap-1 cursor-pointer disabled:opacity-50"
          >
            {testingRun ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Play className="w-3.5 h-3.5" />
            )}
            <span>{testingRun ? bi('运行中…', 'Running…', lang) : bi('测试', 'Test', lang)}</span>
          </button>

          <button
            type="button"
            data-testid="routine-action-edit"
            onClick={() => openEditForm(selectedRoutine)}
            className="h-9 rounded-[12px] bg-[var(--rok-bg-surface-2)] hover:bg-[var(--rok-border)] text-[12px] font-semibold flex items-center justify-center gap-1 cursor-pointer"
          >
            <Pencil className="w-3.5 h-3.5" />
            <span>{bi('编辑', 'Edit', lang)}</span>
          </button>

          <button
            type="button"
            data-testid="routine-action-delete"
            onClick={() => setDeleteConfirmOpen(true)}
            className="h-9 rounded-[12px] bg-[var(--rok-danger)]/10 hover:bg-[var(--rok-danger)]/20 text-[var(--rok-danger)] text-[12px] font-semibold flex items-center justify-center gap-1 cursor-pointer"
          >
            <Trash2 className="w-3.5 h-3.5" />
            <span>{bi('删除', 'Delete', lang)}</span>
          </button>
        </div>

        {/* Recent Runs History (limit 10, expandable rows) */}
        <div
          data-testid="routine-run-history"
          className="p-3.5 rounded-[14px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] space-y-2"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11.5px] font-semibold text-[var(--rok-text-muted)]">
              {bi('最近运行记录', 'Recent Runs', lang)} ({runs.length})
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                data-testid="routine-rerun-btn"
                disabled={rerunning}
                onClick={() => void handleRerun(selectedRoutine.id)}
                className="text-[11px] font-semibold text-[var(--rok-text-primary)] hover:underline inline-flex items-center gap-1 cursor-pointer disabled:opacity-40"
              >
                <Play className="w-3 h-3" />
                <span>{bi('重跑', 'Rerun', lang)}</span>
              </button>
              <button
                type="button"
                data-testid="routine-runs-refresh"
                onClick={() => loadRuns(selectedRoutine.id)}
                className="text-[11px] text-[var(--rok-text-secondary)] hover:text-[var(--rok-text-primary)] inline-flex items-center gap-1 cursor-pointer"
              >
                <RefreshCw className={`w-3 h-3 ${runsLoading ? 'animate-spin' : ''}`} />
                <span>{bi('刷新', 'Refresh', lang)}</span>
              </button>
            </div>
          </div>
          {runsLoading && runs.length === 0 ? (
            <div className="py-3 flex justify-center text-[var(--rok-text-muted)]">
              <Loader2 className="w-4 h-4 animate-spin" />
            </div>
          ) : runs.length === 0 ? (
            <div className="py-2 text-xs text-[var(--rok-text-muted)]">
              {bi('暂无运行记录', 'No runs recorded yet', lang)}
            </div>
          ) : (
            <div data-testid="routine-runs-list" className="divide-y divide-[var(--rok-border-subtle)]">
              {runs.map((run) => {
                const expanded = Boolean(expandedRunIds[run.id]);
                const isOk = run.status === 'ok' || run.status === 'success';
                const isErr = run.status === 'error' || run.status === 'failed';
                const dur =
                  typeof run.durationMs === 'number'
                    ? run.durationMs >= 1000
                      ? `${(run.durationMs / 1000).toFixed(1)}s`
                      : `${run.durationMs}ms`
                    : '—';
                return (
                  <div key={run.id} data-testid={`routine-run-row-${run.id}`} className="py-2 first:pt-0 last:pb-0">
                    <button
                      type="button"
                      data-testid={`routine-run-toggle-${run.id}`}
                      onClick={() =>
                        setExpandedRunIds((prev) => ({ ...prev, [run.id]: !prev[run.id] }))
                      }
                      className="w-full flex items-center justify-between gap-2 text-left cursor-pointer"
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <span
                          className={`px-1.5 py-0.5 rounded-full text-[10px] font-semibold uppercase shrink-0 ${
                            isOk
                              ? 'bg-[var(--rok-success)]/12 text-[var(--rok-success)]'
                              : isErr
                                ? 'bg-[var(--rok-danger)]/12 text-[var(--rok-danger)]'
                                : 'bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-primary)]'
                          }`}
                        >
                          {run.status}
                        </span>
                        <span className="text-[11.5px] text-[var(--rok-text-secondary)] truncate">
                          {run.startedAtMs ? formatListTime(run.startedAtMs, lang) : run.id}
                        </span>
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0 text-[11px] font-mono text-[var(--rok-text-muted)]">
                        <span>{dur}</span>
                        <ChevronDown
                          className={`w-3.5 h-3.5 transition-transform ${
                            expanded ? 'rotate-180' : ''
                          }`}
                        />
                      </div>
                    </button>
                    {expanded && (
                      <div
                        data-testid={`routine-run-output-${run.id}`}
                        className="mt-2 p-2.5 rounded-[10px] bg-[var(--rok-bg-surface-2)]/70 text-[11.5px] font-mono whitespace-pre-wrap break-words text-[var(--rok-text-primary)]"
                      >
                        {run.error || run.output || run.summary || bi('无输出详情', 'No output recorded', lang)}
                      </div>
                    )}
                  </div>
                );
              })}
              {runsCursor && (
                <div className="pt-2 flex justify-center">
                  <button
                    type="button"
                    data-testid="routine-runs-load-more"
                    disabled={runsLoading}
                    onClick={() => loadRuns(selectedRoutine.id, runsCursor)}
                    className="h-7 px-3 rounded-full bg-[var(--rok-bg-surface-2)] text-[11px] font-medium cursor-pointer"
                  >
                    {bi('加载更多记录', 'Load more runs', lang)}
                  </button>
                </div>
              )}
            </div>
          )}
        </div>

        <Modal
          open={deleteConfirmOpen}
          onClose={() => !deleting && setDeleteConfirmOpen(false)}
          closeDisabled={deleting}
          title={bi('删除例行任务', 'Delete Routine', lang)}
          maxWidthClass="max-w-sm"
          testId="routine-delete-confirm-modal"
        >
          <div className="p-4 space-y-4">
            <p className="text-sm text-[var(--rok-text-secondary)] m-0">
              {bi(
                `确定要删除例行任务“${selectedRoutine.name}”吗？此操作无法撤销。`,
                `Delete routine "${selectedRoutine.name}"? This action cannot be undone.`,
                lang,
              )}
            </p>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                data-testid="routine-delete-cancel-btn"
                disabled={deleting}
                onClick={() => setDeleteConfirmOpen(false)}
                className="h-9 px-4 rounded-full bg-[var(--rok-bg-surface-2)] text-xs font-semibold cursor-pointer"
              >
                {bi('取消', 'Cancel', lang)}
              </button>
              <button
                type="button"
                data-testid="routine-delete-confirm-btn"
                disabled={deleting}
                onClick={() => void handleConfirmDeleteRoutine()}
                className="h-9 px-4 rounded-full bg-[var(--rok-danger)] text-white text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
              >
                {deleting && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                <span>{bi('确认删除', 'Delete', lang)}</span>
              </button>
            </div>
          </div>
        </Modal>
      </div>
    );
  }

  return (
    <div data-testid="detail-routines-tab" className="space-y-4">
      <div className="flex items-center justify-between">
        <h3 className="text-[12px] font-medium text-[var(--rok-text-muted)]">
          {bi('例行任务', 'Routines', lang)}
        </h3>
        <button
          type="button"
          data-testid="routine-create-btn"
          onClick={() => (formMode === 'create' ? setFormMode('closed') : openCreateForm())}
          className="h-7 px-2.5 rounded-full bg-[var(--rok-bg-surface-2)] text-[12px] font-semibold flex items-center gap-1 cursor-pointer"
        >
          <Plus className="w-3.5 h-3.5" />
          <span>{bi('新建', 'New', lang)}</span>
        </button>
      </div>

      {needsReconnectConnectors.length > 0 && (
        <div
          data-testid="routine-connectors-reconnect-badge"
          className="px-3 py-2 rounded-[12px] bg-amber-500/12 border border-amber-500/30 text-amber-800 dark:text-amber-200 flex items-center justify-between gap-2 text-[11.5px]"
        >
          <span className="truncate">
            {bi(
              `连接器待重新授权：${needsReconnectConnectors.map((c) => c.name).join('、')}`,
              `Connector needs reconnect: ${needsReconnectConnectors.map((c) => c.name).join(', ')}`,
              lang,
            )}
          </span>
          <button
            type="button"
            onClick={() => openConnectors('accounts')}
            className="h-6 px-2.5 rounded-full bg-amber-600 text-white text-[11px] font-semibold shrink-0 cursor-pointer"
          >
            {bi('重连', 'Reconnect', lang)}
          </button>
        </div>
      )}

      {formMode !== 'closed' && renderForm()}

      {routines.length === 0 ? (
        <div className="text-[13px] text-[var(--rok-text-muted)] py-2">
          {bi('暂无例行任务', 'No routines yet', lang)}
        </div>
      ) : (
        <div className="space-y-2">
          {routines.map((r) => {
            const triggerKind = resolveRoutineTriggerType(r);
            const rawCron = resolveRoutineCron(r);
            const routineTz = resolveRoutineTimeZone(r);
            const scheduleLabel = formatRoutineTriggerSummary(
              {
                triggerType: triggerKind,
                cron: rawCron,
                schedule: r.schedule,
                triggerDescription: r.triggerDescription,
                eventTrigger: r.eventTrigger,
              },
              lang,
            );
            const nextRunText =
              triggerKind === 'cron' && r.enabled && r.nextRunAtMs
                ? formatNextRunTime(r.nextRunAtMs, lang, { timeZone: routineTz || undefined })
                : '';
            const showTzHint =
              triggerKind === 'cron' && Boolean(routineTz) && routineTz !== browserTimeZone();
            const timeTitle =
              triggerKind === 'cron' ? [rawCron, routineTz].filter(Boolean).join(' · ') : undefined;
            return (
              <div
                key={r.id}
                data-testid={`routine-item-${r.id}`}
                role="button"
                tabIndex={0}
                onClick={() => {
                  setFormMode('closed');
                  setSelectedId(r.id);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    setFormMode('closed');
                    setSelectedId(r.id);
                  }
                }}
                className="p-3 rounded-[14px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] hover:bg-[var(--rok-bg-surface-2)]/55 transition space-y-1.5 cursor-pointer"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-[13.5px] truncate">{r.name}</span>
                  <div
                    className="flex items-center gap-2 shrink-0"
                    onClick={(e) => e.stopPropagation()}
                    onKeyDown={(e) => e.stopPropagation()}
                  >
                    <span
                      className={`text-[10.5px] px-2 py-0.5 rounded-full font-medium shrink-0 ${
                        r.enabled
                          ? 'bg-[var(--rok-success)]/12 text-[var(--rok-success)]'
                          : 'bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-muted)]'
                      }`}
                    >
                      {r.enabled ? bi('已启用', 'Active', lang) : bi('已暂停', 'Paused', lang)}
                    </span>
                    <RokBotSwitch
                      size="sm"
                      testId={`routine-row-switch-${r.id}`}
                      ariaLabel={r.name}
                      checked={r.enabled}
                      onChange={(checked) => handleSerializedToggle(r.id, checked)}
                    />
                  </div>
                </div>
                <div className="flex items-center gap-1.5 text-[11.5px] text-[var(--rok-text-muted)] min-w-0">
                  {triggerKind === 'webhook' ? (
                    <Globe className="w-3.5 h-3.5 text-[var(--rok-text-primary)] shrink-0" />
                  ) : triggerKind === 'event' ? (
                    <Zap className="w-3.5 h-3.5 shrink-0" />
                  ) : triggerKind === 'manual' ? (
                    <Hand className="w-3.5 h-3.5 shrink-0" />
                  ) : (
                    <Clock className="w-3.5 h-3.5 shrink-0" />
                  )}
                  <span className="truncate" title={timeTitle}>
                    {scheduleLabel}
                  </span>
                  {nextRunText && (
                    <span
                      data-testid="routine-next-run"
                      className="shrink-0 text-[11px] text-[var(--rok-text-muted)] opacity-80"
                    >
                      · {bi('下次', 'Next', lang)} {nextRunText}
                    </span>
                  )}
                  {showTzHint && (
                    <span
                      data-testid="routine-tz-hint"
                      className="shrink-0 px-1.5 py-0 rounded bg-[var(--rok-bg-surface-2)] text-[10px] text-[var(--rok-text-muted)]"
                    >
                      {routineTz}
                    </span>
                  )}
                  {r.unattendedPolicy && r.unattendedPolicy !== 'ask' && (
                    <span
                      data-testid={`routine-row-policy-${r.id}`}
                      className={`shrink-0 px-1.5 py-0 rounded text-[10px] font-medium ${
                        r.unattendedPolicy === 'allow-all'
                          ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                          : 'bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-muted)]'
                      }`}
                    >
                      {r.unattendedPolicy}
                    </span>
                  )}
                </div>
                <p className="text-[12.5px] text-[var(--rok-text-secondary)] line-clamp-2 m-0">
                  {r.prompt}
                </p>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};

export const LibrarySubTab: React.FC<{ agentId: string }> = ({ agentId }) => {
  const lang = useSessionStore((s) => s.lang);
  const pushToast = useUiStore((s) => s.pushToast);
  const openLightbox = useUiStore((s) => s.openLightbox);
  const openStageItem = useUiStore((s) => s.openStageItem);
  const [kindTab, setKindTab] = useState<'all' | 'file' | 'doc' | 'canvas' | 'link' | 'page'>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [debouncedSearchQuery, setDebouncedSearchQuery] = useState('');
  const [sortMode, setSortMode] = useState<'newest' | 'name' | 'size'>('newest');
  const libCacheKey = detailCacheKeys.library(agentId, kindTab, sortMode);
  const initialLib = getBotDetailCacheValue<
    LibraryCachePayload<LibraryFile, LibraryUnifiedItem, LibraryLink, LibraryPage>
  >(libCacheKey);
  const [files, setFiles] = useState<LibraryFile[]>(() => initialLib?.files ?? []);
  const [totalBytes, setTotalBytes] = useState(() => initialLib?.totalBytes ?? 0);
  const [canEdit, setCanEdit] = useState(() => initialLib?.canEdit ?? true);
  const [unifiedItems, setUnifiedItems] = useState<LibraryUnifiedItem[]>(
    () => initialLib?.unifiedItems ?? [],
  );
  const [links, setLinks] = useState<LibraryLink[]>(() => initialLib?.links ?? []);
  const [pages, setPages] = useState<LibraryPage[]>(() => initialLib?.pages ?? []);
  const [newLinkUrl, setNewLinkUrl] = useState('');
  const [newLinkTitle, setNewLinkTitle] = useState('');
  const [showNewLinkForm, setShowNewLinkForm] = useState(false);
  const [newPageTitle, setNewPageTitle] = useState('');
  const [newPageContent, setNewPageContent] = useState('');
  const [showNewPageForm, setShowNewPageForm] = useState(false);
  const [audioPreview, setAudioPreview] = useState<{ file: LibraryFile; src: string } | null>(null);
  const [docPreview, setDocPreview] = useState<LibraryFile | null>(null);
  const [openingName, setOpeningName] = useState<string | null>(null);
  const loadSeqRef = useRef(0);

  useEffect(() => {
    return () => {
      loadSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    if (searchQuery === debouncedSearchQuery) return;
    const timer = window.setTimeout(() => {
      setDebouncedSearchQuery(searchQuery);
    }, 200);
    return () => window.clearTimeout(timer);
  }, [searchQuery, debouncedSearchQuery]);

  const load = useCallback(() => {
    const seq = ++loadSeqRef.current;
    const query = debouncedSearchQuery.trim();
    const key = detailCacheKeys.library(agentId, kindTab, sortMode);
    const cacheable = query === '';
    const cached = cacheable
      ? getBotDetailCacheValue<
          LibraryCachePayload<LibraryFile, LibraryUnifiedItem, LibraryLink, LibraryPage>
        >(key)
      : undefined;
    if (cached) {
      setFiles(cached.files);
      setTotalBytes(cached.totalBytes);
      setCanEdit(cached.canEdit);
      setUnifiedItems(cached.unifiedItems);
      setLinks(cached.links);
      setPages(cached.pages);
    }

    const patchCache = (
      partial: Partial<
        LibraryCachePayload<LibraryFile, LibraryUnifiedItem, LibraryLink, LibraryPage>
      >,
    ) => {
      if (!cacheable) return;
      const cur =
        getBotDetailCacheValue<
          LibraryCachePayload<LibraryFile, LibraryUnifiedItem, LibraryLink, LibraryPage>
        >(key) ?? {
          files: [],
          totalBytes: 0,
          canEdit: true,
          unifiedItems: [],
          links: [],
          pages: [],
        };
      setBotDetailCache(key, { ...cur, ...partial });
    };

    void api
      .listLibraryFiles(agentId)
      .then((res) => {
        if (seq !== loadSeqRef.current) return;
        const nextFiles = res.files ?? [];
        const nextBytes = res.totalBytes ?? 0;
        const nextEdit = res.canEdit ?? true;
        setFiles(nextFiles);
        setTotalBytes(nextBytes);
        setCanEdit(nextEdit);
        patchCache({ files: nextFiles, totalBytes: nextBytes, canEdit: nextEdit });
      })
      .catch(() => {
        if (seq === loadSeqRef.current && !cached) setFiles([]);
      });

    if (typeof api.listUnifiedLibrary === 'function') {
      void api
        .listUnifiedLibrary({
          agentId,
          ...(kindTab !== 'all' ? { kind: kindTab } : {}),
          ...(query ? { q: query } : {}),
          sort: sortMode,
        })
        .then((res) => {
          if (seq !== loadSeqRef.current) return;
          const items = Array.isArray(res?.items) ? res.items : [];
          setUnifiedItems(items);
          patchCache({ unifiedItems: items });
        })
        .catch(() => {
          if (seq === loadSeqRef.current && !cached) setUnifiedItems([]);
        });
    }
    if ((kindTab === 'all' || kindTab === 'link') && typeof api.listLibraryLinks === 'function') {
      void api
        .listLibraryLinks({ agentId })
        .then((res) => {
          if (seq !== loadSeqRef.current) return;
          const nextLinks = Array.isArray(res?.links) ? res.links : [];
          setLinks(nextLinks);
          patchCache({ links: nextLinks });
        })
        .catch(() => {
          if (seq === loadSeqRef.current && !cached) setLinks([]);
        });
    }
    if ((kindTab === 'all' || kindTab === 'page') && typeof api.listLibraryPages === 'function') {
      void api
        .listLibraryPages({ agentId })
        .then((res) => {
          if (seq !== loadSeqRef.current) return;
          const nextPages = Array.isArray(res?.pages) ? res.pages : [];
          setPages(nextPages);
          patchCache({ pages: nextPages });
        })
        .catch(() => {
          if (seq === loadSeqRef.current && !cached) setPages([]);
        });
    }
  }, [agentId, kindTab, debouncedSearchQuery, sortMode]);

  useEffect(() => {
    load();
    return () => {
      loadSeqRef.current += 1;
    };
  }, [load]);

  const handleUpload = async (fileList: FileList | null) => {
    if (!fileList?.length) return;
    for (const file of Array.from(fileList)) {
      try {
        const base64 = bytesToBase64(await file.arrayBuffer());
        await api.uploadLibraryFile({
          agentId,
          fileName: file.name,
          contentType: file.type || 'application/octet-stream',
          base64,
        });
        load();
      } catch (err) {
        pushToast(err instanceof Error ? err.message : 'Upload failed', 'danger');
      }
    }
  };

  const handleDownload = async (f: LibraryFile) => {
    try {
      const b64 = await api.downloadLibraryFileBase64(agentId, f.name);
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
      await api.transport.saveFile(f.name, bytes, f.contentType);
    } catch {
      pushToast(bi('下载失败', 'Download failed', lang), 'danger');
    }
  };

  const handlePreviewFile = async (f: LibraryFile) => {
    const visual = resolveFileVisual(f.name, f.contentType);
    if (visual.category === 'image') {
      setOpeningName(f.name);
      try {
        const b64 = await api.downloadLibraryFileBase64(agentId, f.name);
        const mime = f.contentType || 'image/png';
        openLightbox([{ id: `lib-${f.name}`, name: f.name, src: `data:${mime};base64,${b64}` }], 0);
      } catch {
        pushToast(bi('图片加载失败', 'Image preview failed', lang), 'danger');
      } finally {
        setOpeningName(null);
      }
      return;
    }
    if (visual.category === 'audio') {
      setOpeningName(f.name);
      try {
        const b64 = await api.downloadLibraryFileBase64(agentId, f.name);
        const mime = f.contentType || 'audio/mpeg';
        setAudioPreview({ file: f, src: `data:${mime};base64,${b64}` });
      } catch {
        pushToast(bi('音频加载失败', 'Audio preview failed', lang), 'danger');
      } finally {
        setOpeningName(null);
      }
      return;
    }
    setDocPreview(f);
  };

  const handleCreateLink = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newLinkUrl.trim()) return;
    const safeUrl = getSafeLibraryHttpUrl(newLinkUrl);
    if (!safeUrl) {
      pushToast(bi('仅支持 http:// 或 https:// 链接', 'Only http:// or https:// links are allowed', lang), 'warning');
      return;
    }
    try {
      await api.createLibraryLink({
        agentId,
        url: safeUrl,
        ...(newLinkTitle.trim() ? { title: newLinkTitle.trim() } : {}),
      });
      setNewLinkUrl('');
      setNewLinkTitle('');
      setShowNewLinkForm(false);
      load();
      pushToast(bi('已保存链接到资料库', 'Link saved to library', lang), 'success');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Save link failed', 'danger');
    }
  };

  const handleCreatePage = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newPageTitle.trim()) return;
    try {
      await api.createLibraryPage({
        agentId,
        title: newPageTitle.trim(),
        content: newPageContent,
      });
      setNewPageTitle('');
      setNewPageContent('');
      setShowNewPageForm(false);
      load();
      pushToast(bi('已创建知识页面', 'Library page created', lang), 'success');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Create page failed', 'danger');
    }
  };

  const filteredFiles = React.useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const list = q ? files.filter((f) => f.name.toLowerCase().includes(q)) : [...files];
    if (sortMode === 'name') list.sort((a, b) => a.name.localeCompare(b.name));
    else if (sortMode === 'size') list.sort((a, b) => b.sizeBytes - a.sizeBytes);
    else list.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
    return list;
  }, [files, searchQuery, sortMode]);

  return (
    <div data-testid="detail-library-tab" className="space-y-3">
      {/* Unified Library Hub Kind Tabs + Search + Sort */}
      <div className="flex items-center gap-1 flex-wrap">
        {(['all', 'file', 'doc', 'canvas', 'link', 'page'] as const).map((k) => (
          <button
            key={k}
            type="button"
            data-testid={`library-kind-tab-${k}`}
            onClick={() => setKindTab(k)}
            className={`h-7 px-2.5 rounded-full text-[11.5px] font-medium cursor-pointer ${
              kindTab === k
                ? 'bg-[var(--rok-accent)] text-[var(--rok-accent-text)]'
                : 'bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)]'
            }`}
          >
            {k === 'all'
              ? bi('全部', 'All', lang)
              : k === 'file'
                ? bi('文件', 'Files', lang)
                : k === 'doc'
                  ? bi('文档', 'Docs', lang)
                  : k === 'canvas'
                    ? bi('画布', 'Canvas', lang)
                    : k === 'link'
                      ? bi('链接', 'Links', lang)
                      : bi('页面', 'Pages', lang)}
          </button>
        ))}
      </div>

      <div className="flex items-center gap-1.5">
        <input
          type="text"
          data-testid="library-search-input"
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          placeholder={bi('搜索资料库…', 'Search library…', lang)}
          className="flex-1 min-w-0 h-8 px-3 rounded-full bg-[var(--rok-bg-surface-2)] text-[12px] outline-none"
        />
        <RokBotSelect
          size="pill"
          testId="library-sort-select"
          value={sortMode}
          options={[
            { value: 'newest', label: bi('最新', 'Newest', lang) },
            { value: 'name', label: bi('名称', 'Name', lang) },
            { value: 'size', label: bi('大小', 'Size', lang) },
          ]}
          onChange={(val) => setSortMode(val as 'newest' | 'name' | 'size')}
          className="h-8"
        />
      </div>

      <div className="flex items-center justify-between gap-2 flex-wrap">
        <span className="text-[12px] text-[var(--rok-text-muted)]">
          {bi(`共 ${files.length} 个文件 · ${formatBytes(totalBytes)}`, `${files.length} files · ${formatBytes(totalBytes)}`, lang)}
        </span>
        {canEdit && (
          <div className="flex items-center gap-1">
            <button
              type="button"
              data-testid="library-add-link-btn"
              onClick={() => setShowNewLinkForm((v) => !v)}
              className="h-7 px-2.5 rounded-full bg-[var(--rok-bg-surface-2)] text-[11px] font-medium cursor-pointer"
            >
              + {bi('链接', 'Link', lang)}
            </button>
            <button
              type="button"
              data-testid="library-add-page-btn"
              onClick={() => setShowNewPageForm((v) => !v)}
              className="h-7 px-2.5 rounded-full bg-[var(--rok-bg-surface-2)] text-[11px] font-medium cursor-pointer"
            >
              + {bi('页面', 'Page', lang)}
            </button>
            <label className="h-7 px-2.5 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-[11px] font-semibold flex items-center gap-1 cursor-pointer">
              <Upload className="w-3 h-3" />
              <span>{bi('上传', 'Upload', lang)}</span>
              <input
                type="file"
                multiple
                className="hidden"
                onChange={(e) => {
                  void handleUpload(e.target.files);
                  e.target.value = '';
                }}
              />
            </label>
          </div>
        )}
      </div>

      {showNewLinkForm && (
        <form
          data-testid="library-new-link-form"
          onSubmit={handleCreateLink}
          className="p-2.5 rounded-[12px] bg-[var(--rok-bg-surface-2)]/70 space-y-2"
        >
          <input
            type="url"
            required
            data-testid="library-link-url-input"
            value={newLinkUrl}
            onChange={(e) => setNewLinkUrl(e.target.value)}
            placeholder="https://example.com"
            className="w-full h-8 px-2.5 rounded-lg bg-[var(--rok-bg-card)] text-[12px] outline-none"
          />
          <input
            type="text"
            data-testid="library-link-title-input"
            value={newLinkTitle}
            onChange={(e) => setNewLinkTitle(e.target.value)}
            placeholder={bi('标题（可选）', 'Title (optional)', lang)}
            className="w-full h-8 px-2.5 rounded-lg bg-[var(--rok-bg-card)] text-[12px] outline-none"
          />
          <div className="flex justify-end gap-1.5">
            <button type="submit" data-testid="library-link-submit-btn" className="h-7 px-3 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-[11px] font-semibold cursor-pointer">
              {bi('保存链接', 'Save Link', lang)}
            </button>
          </div>
        </form>
      )}

      {showNewPageForm && (
        <form
          data-testid="library-new-page-form"
          onSubmit={handleCreatePage}
          className="p-2.5 rounded-[12px] bg-[var(--rok-bg-surface-2)]/70 space-y-2"
        >
          <input
            type="text"
            required
            data-testid="library-page-title-input"
            value={newPageTitle}
            onChange={(e) => setNewPageTitle(e.target.value)}
            placeholder={bi('页面标题', 'Page title', lang)}
            className="w-full h-8 px-2.5 rounded-lg bg-[var(--rok-bg-card)] text-[12px] outline-none"
          />
          <textarea
            rows={3}
            data-testid="library-page-content-input"
            value={newPageContent}
            onChange={(e) => setNewPageContent(e.target.value)}
            placeholder={bi('Markdown 内容…', 'Markdown content…', lang)}
            className="w-full p-2 rounded-lg bg-[var(--rok-bg-card)] text-[12px] outline-none"
          />
          <div className="flex justify-end gap-1.5">
            <button type="submit" data-testid="library-page-submit-btn" className="h-7 px-3 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-[11px] font-semibold cursor-pointer">
              {bi('保存页面', 'Save Page', lang)}
            </button>
          </div>
        </form>
      )}

      {(kindTab === 'all' || kindTab === 'link') && links.length > 0 && (
        <div data-testid="library-links-list" className="space-y-1.5">
          {links.map((lk) => {
            const safeUrl = getSafeLibraryHttpUrl(lk.url);
            return (
              <div
                key={lk.id}
                data-testid={`library-link-row-${lk.id}`}
                className="px-3 py-2 rounded-[12px] border border-[var(--rok-border-subtle)] bg-[var(--rok-bg-card)] flex items-center justify-between gap-2"
              >
                {safeUrl ? (
                  <a
                    href={safeUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="min-w-0 flex-1 text-[12.5px] font-medium text-[var(--rok-text-primary)] truncate"
                  >
                    {lk.title || lk.url}
                  </a>
                ) : (
                  <span className="min-w-0 flex-1 text-[12.5px] font-medium text-[var(--rok-text-muted)] truncate">
                    {lk.title || lk.url}
                  </span>
                )}
                <button
                  type="button"
                  data-testid={`library-link-delete-${lk.id}`}
                  onClick={() => void api.deleteLibraryLink(lk.id).then(load)}
                  className="w-6 h-6 rounded-full hover:bg-[var(--rok-danger)]/10 text-[var(--rok-danger)] flex items-center justify-center cursor-pointer"
                >
                  <Trash2 className="w-3 h-3" />
                </button>
              </div>
            );
          })}
        </div>
      )}

      {(kindTab === 'all' || kindTab === 'page') && pages.length > 0 && (
        <div data-testid="library-pages-list" className="space-y-1.5">
          {pages.map((pg) => (
            <div
              key={pg.id}
              data-testid={`library-page-row-${pg.id}`}
              className="px-3 py-2 rounded-[12px] border border-[var(--rok-border-subtle)] bg-[var(--rok-bg-card)] flex items-center justify-between gap-2"
            >
              <button
                type="button"
                onClick={() =>
                  openStageItem({
                    id: `page-${pg.id}`,
                    kind: 'markdown',
                    title: pg.title,
                    content: pg.content,
                    agentId,
                  })
                }
                className="min-w-0 flex-1 text-left text-[12.5px] font-medium truncate cursor-pointer"
              >
                {pg.title}
              </button>
              <button
                type="button"
                data-testid={`library-page-delete-${pg.id}`}
                onClick={() => void api.deleteLibraryPage(pg.id).then(load)}
                className="w-6 h-6 rounded-full hover:bg-[var(--rok-danger)]/10 text-[var(--rok-danger)] flex items-center justify-center cursor-pointer"
              >
                <Trash2 className="w-3 h-3" />
              </button>
            </div>
          ))}
        </div>
      )}

      {kindTab !== 'all' && kindTab !== 'file' && kindTab !== 'link' && kindTab !== 'page' && (
        <div data-testid="library-unified-list" className="space-y-1.5">
          {unifiedItems.length === 0 ? (
            <div className="py-6 text-center text-[12.5px] text-[var(--rok-text-muted)]">
              {bi('暂无该类型内容', 'No items for this category', lang)}
            </div>
          ) : (
            unifiedItems.map((it) => (
              <button
                key={it.id}
                type="button"
                data-testid={`library-unified-row-${it.id}`}
                onClick={() =>
                  openStageItem({
                    id: it.id,
                    kind: it.kind === 'canvas' ? 'canvas' : 'markdown',
                    title: it.title,
                    subtitle: it.subtitle,
                    url: getSafeLibraryHttpUrl(it.url ?? undefined) ?? undefined,
                    agentId,
                  })
                }
                className="w-full text-left px-3 py-2 rounded-[12px] border border-[var(--rok-border-subtle)] bg-[var(--rok-bg-card)] text-[12.5px] font-medium truncate cursor-pointer"
              >
                {it.title}
              </button>
            ))
          )}
        </div>
      )}

      {(kindTab === 'all' || kindTab === 'file') && (
        filteredFiles.length === 0 ? (
        <div className="py-6 text-center text-[13px] text-[var(--rok-text-muted)]">
          {bi('资料库暂无文件', 'Library is empty', lang)}
        </div>
      ) : (
        <div className="divide-y divide-[var(--rok-border-subtle)] border border-[var(--rok-border-subtle)] rounded-[14px] bg-[var(--rok-bg-card)] overflow-hidden">
          {filteredFiles.map((f) => {
            const visual = resolveFileVisual(f.name, f.contentType);
            const Icon = visual.Icon;
            const isOpening = openingName === f.name;
            return (
              <div
                key={f.name}
                data-testid={`library-file-row-${f.name}`}
                className="px-3 py-2.5 flex items-center justify-between gap-2 hover:bg-[var(--rok-bg-surface-2)]/40 transition"
              >
                <button
                  type="button"
                  data-testid={`library-file-open-${f.name}`}
                  onClick={() => void handlePreviewFile(f)}
                  className="flex items-center gap-2.5 min-w-0 flex-1 text-left cursor-pointer"
                >
                  <span
                    style={{
                      backgroundColor: `color-mix(in srgb, ${visual.color} 14%, transparent)`,
                      color: visual.color,
                    }}
                    className="w-8 h-8 rounded-[10px] flex items-center justify-center shrink-0"
                  >
                    {isOpening ? <Loader2 className="w-4 h-4 animate-spin" /> : <Icon className="w-4 h-4" />}
                  </span>
                  <div className="min-w-0">
                    <div className="text-[13.5px] font-medium truncate">{f.name}</div>
                    <div className="text-[11.5px] text-[var(--rok-text-muted)]">
                      {formatBytes(f.sizeBytes)}
                    </div>
                  </div>
                </button>
                <div className="flex items-center gap-1 shrink-0">
                  <button
                    type="button"
                    data-testid={`library-file-preview-${f.name}`}
                    onClick={() => void handlePreviewFile(f)}
                    aria-label={bi('预览', 'Preview', lang)}
                    className="w-7 h-7 rounded-full hover:bg-[var(--rok-bg-surface-2)] flex items-center justify-center cursor-pointer"
                  >
                    <Eye className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    data-testid={`library-file-download-${f.name}`}
                    onClick={() => void handleDownload(f)}
                    aria-label={bi('下载', 'Download', lang)}
                    className="w-7 h-7 rounded-full hover:bg-[var(--rok-bg-surface-2)] flex items-center justify-center cursor-pointer"
                  >
                    <Download className="w-3.5 h-3.5" />
                  </button>
                  {canEdit && (
                    <button
                      type="button"
                      data-testid={`library-file-delete-${f.name}`}
                      onClick={() => void api.deleteLibraryFile(agentId, f.name).then(load)}
                      aria-label={bi('删除', 'Delete', lang)}
                      className="w-7 h-7 rounded-full hover:bg-[var(--rok-danger)]/10 text-[var(--rok-danger)] flex items-center justify-center cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      ))}

      {audioPreview && (
        <AudioNowPlayingModal
          open
          onClose={() => setAudioPreview(null)}
          src={audioPreview.src}
          name={audioPreview.file.name}
          lang={lang}
          onDownload={() => void handleDownload(audioPreview.file)}
        />
      )}

      {docPreview && (
        <DocumentPreviewModal
          open
          onClose={() => setDocPreview(null)}
          agentId={agentId}
          name={docPreview.name}
          mimeType={docPreview.contentType}
          streamUrl={api.transport.assetUrl(
            `/local/files/content?agentId=${encodeURIComponent(agentId)}&name=${encodeURIComponent(docPreview.name)}`,
          )}
          loadBase64={() => api.downloadLibraryFileBase64(agentId, docPreview.name)}
          lang={lang}
          onDownload={() => void handleDownload(docPreview)}
        />
      )}
    </div>
  );
};

export const ContextSubTab: React.FC<{ agentId: string }> = ({ agentId }) => {
  const lang = useSessionStore((s) => s.lang);
  const pushToast = useUiStore((s) => s.pushToast);
  const [ctx, setCtx] = useState<ContextOverviewItem | null>(null);
  const [compacting, setCompacting] = useState(false);
  const [slimming, setSlimming] = useState(false);

  const [memoryContent, setMemoryContent] = useState('');
  const [savedMemoryContent, setSavedMemoryContent] = useState('');
  const [memoryEntries, setMemoryEntries] = useState<BotMemoryEntry[]>([]);
  const [memoryReadOnly, setMemoryReadOnly] = useState(false);
  const [memoryLoading, setMemoryLoading] = useState(false);
  const [memorySaving, setMemorySaving] = useState(false);
  const [memoryExtracting, setMemoryExtracting] = useState(false);
  const [memoryDreaming, setMemoryDreaming] = useState(false);
  const [memoryLearnEnabled, setMemoryLearnEnabled] = useState(false);
  const [memorySharedAccess, setMemorySharedAccess] = useState<'read_write' | 'read_only' | 'disabled'>('read_write');
  const [memoryExternalEnabled, setMemoryExternalEnabled] = useState(true);
  const [memoryExternalLabel, setMemoryExternalLabel] = useState('');
  const [memoryBudget, setMemoryBudget] = useState<{ usedChars: number; budgetChars: number; usagePct: number } | null>(null);
  const [memoryError, setMemoryError] = useState<string | null>(null);
  const ctxSeqRef = useRef(0);
  const memSeqRef = useRef(0);

  useEffect(() => {
    return () => {
      ctxSeqRef.current += 1;
      memSeqRef.current += 1;
    };
  }, []);

  const load = useCallback(() => {
    const seq = ++ctxSeqRef.current;
    void api
      .getContextDetail(agentId, true)
      .then((res) => {
        if (seq === ctxSeqRef.current) setCtx(res);
      })
      .catch(() => {
        if (seq === ctxSeqRef.current) setCtx(null);
      });
  }, [agentId]);

  const loadMemory = useCallback(() => {
    const seq = ++memSeqRef.current;
    setMemoryLoading(true);
    setMemoryError(null);
    void api
      .getAgentMemory(agentId)
      .then((res) => {
        if (seq !== memSeqRef.current) return;
        setMemoryContent(res.content ?? '');
        setSavedMemoryContent(res.content ?? '');
        setMemoryEntries((res.entries ?? []) as BotMemoryEntry[]);
        setMemoryReadOnly(Boolean((res as { readOnly?: boolean }).readOnly));
        if (typeof res.learnEnabled === 'boolean') setMemoryLearnEnabled(res.learnEnabled);
        if (res.policy) {
          setMemoryLearnEnabled(Boolean(res.policy.learnEnabled));
          setMemorySharedAccess(res.policy.sharedMemoryAccess);
          setMemoryExternalEnabled(res.policy.externalProviderEnabled !== false);
        }
        setMemoryExternalLabel(res.externalProviderLabel || res.externalProviderKind || '');
        if (typeof res.budgetChars === 'number' && typeof res.usedChars === 'number') {
          setMemoryBudget({
            usedChars: res.usedChars,
            budgetChars: res.budgetChars,
            usagePct: typeof res.usagePct === 'number' ? res.usagePct : Math.round((res.usedChars / Math.max(1, res.budgetChars)) * 100),
          });
        } else {
          setMemoryBudget(null);
        }
      })
      .catch((err) => {
        if (seq === memSeqRef.current) {
          setMemoryError(err instanceof Error ? err.message : bi('读取记忆失败', 'Failed to load memory', lang));
        }
      })
      .finally(() => {
        if (seq === memSeqRef.current) setMemoryLoading(false);
      });
  }, [agentId, lang]);

  const handleToggleLearn = async () => {
    const next = !memoryLearnEnabled;
    setMemoryLearnEnabled(next);
    try {
      await api.setAgentMemoryLearnEnabled(agentId, next);
      pushToast(
        next
          ? bi('已开启此 Bot 自动记忆提炼', 'Auto-extraction enabled for this Bot', lang)
          : bi('已关闭此 Bot 自动记忆提炼', 'Auto-extraction paused for this Bot', lang),
        'success',
      );
    } catch (err) {
      setMemoryLearnEnabled(!next);
      pushToast(err instanceof Error ? err.message : 'Update failed', 'danger');
    }
  };

  const handleChangeSharedAccess = async (next: 'read_write' | 'read_only' | 'disabled') => {
    const prev = memorySharedAccess;
    setMemorySharedAccess(next);
    try {
      await api.updateAgentMemoryPolicy(agentId, { sharedMemoryAccess: next });
      pushToast(bi('已更新共享记忆权限', 'Shared memory access updated', lang), 'success');
    } catch (err) {
      setMemorySharedAccess(prev);
      pushToast(err instanceof Error ? err.message : 'Update failed', 'danger');
    }
  };

  const handleToggleExternal = async () => {
    const next = !memoryExternalEnabled;
    setMemoryExternalEnabled(next);
    try {
      await api.updateAgentMemoryPolicy(agentId, { externalProviderEnabled: next });
      pushToast(
        next
          ? bi('已为此 Bot 启用外部记忆插件', 'External memory provider enabled for this Bot', lang)
          : bi('已为此 Bot 停用外部记忆插件', 'External memory provider disabled for this Bot', lang),
        'success',
      );
    } catch (err) {
      setMemoryExternalEnabled(!next);
      pushToast(err instanceof Error ? err.message : 'Update failed', 'danger');
    }
  };

  const handleExtractNow = async () => {
    setMemoryExtracting(true);
    try {
      const res = await api.extractAgentMemoryNow(agentId);
      loadMemory();
      pushToast(
        bi(
          `提炼完成：新增 ${res.added}，替代 ${res.superseded}，强化 ${res.reinforced}`,
          `Extracted: +${res.added}, superseded ${res.superseded}, reinforced ${res.reinforced}`,
          lang,
        ),
        'success',
      );
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Extract failed', 'danger');
    } finally {
      setMemoryExtracting(false);
    }
  };

  const handleDreamNow = async () => {
    setMemoryDreaming(true);
    try {
      const res = await api.runMemoryDream(agentId);
      loadMemory();
      pushToast(
        bi(
          `整理完成：替代 ${res.superseded}，归档 ${res.archived}`,
          `Auto Dream: superseded ${res.superseded}, archived ${res.archived}`,
          lang,
        ),
        'success',
      );
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Dream failed', 'danger');
    } finally {
      setMemoryDreaming(false);
    }
  };

  useEffect(() => {
    load();
    loadMemory();
    return () => {
      ctxSeqRef.current += 1;
      memSeqRef.current += 1;
    };
  }, [load, loadMemory]);

  useEffect(() => {
    const onMemUpdated = (ev: Event) => {
      const detail = (ev as CustomEvent<{ agentId?: string; scope?: string }>).detail;
      if (!detail || !detail.agentId || detail.agentId === agentId) {
        loadMemory();
      }
    };
    window.addEventListener('rokbot:memory-updated', onMemUpdated);
    return () => window.removeEventListener('rokbot:memory-updated', onMemUpdated);
  }, [agentId, loadMemory]);

  const handleSaveMemory = async () => {
    setMemorySaving(true);
    setMemoryError(null);
    try {
      const res = await api.updateAgentMemory(agentId, { content: memoryContent });
      const next = res.content ?? memoryContent;
      setMemoryContent(next);
      setSavedMemoryContent(next);
      pushToast(bi('Bot 记忆已保存', 'Bot memory saved', lang), 'success');
    } catch (err) {
      const msg = err instanceof Error ? err.message : bi('保存记忆失败', 'Failed to save memory', lang);
      setMemoryError(msg);
      pushToast(msg, 'danger');
    } finally {
      setMemorySaving(false);
    }
  };

  const handleCompact = async () => {
    setCompacting(true);
    try {
      await api.compactContext(agentId, true);
      pushToast(bi('上下文已压缩', 'Context compacted', lang), 'success');
      load();
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Compact failed', 'danger');
    } finally {
      setCompacting(false);
    }
  };

  const handleSlim = async () => {
    setSlimming(true);
    try {
      const res = await api.slimContext(agentId);
      pushToast(
        res?.slimmed
          ? bi('旧工具上下文已瘦身归档', 'Tool history slimmed & archived', lang)
          : bi('当前上下文已足够精简', 'Context is already slim', lang),
        'success',
      );
      load();
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Slim failed', 'danger');
    } finally {
      setSlimming(false);
    }
  };

  const used = ctx?.usedTokens ?? 0;
  const total = Math.max(1, ctx?.contextWindowTokens ?? 128000);
  const pct = Math.min(100, Math.round((used / total) * 100));
  const memoryDirty = memoryContent !== savedMemoryContent;

  return (
    <div data-testid="detail-context-tab" className="space-y-4">
      {/* Bot Memory Viewer / Editor */}
      <div
        data-testid="bot-memory-panel"
        className="p-3.5 rounded-[14px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] space-y-2.5"
      >
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-1.5 text-[13.5px] font-semibold">
            <Brain className="w-4 h-4 text-[var(--rok-text-primary)]" />
            <span>{bi('Bot 持久记忆', 'Bot Memory', lang)}</span>
            {memoryDirty && (
              <span className="text-[10.5px] px-1.5 py-0.5 rounded-full bg-[var(--rok-warning)]/15 text-[var(--rok-warning)] font-medium">
                {bi('未保存', 'Unsaved', lang)}
              </span>
            )}
          </div>
          <div className="flex items-center gap-1.5 flex-wrap">
            {!memoryReadOnly && (
              <>
                <button
                  type="button"
                  data-testid="bot-memory-learn-toggle"
                  onClick={() => void handleToggleLearn()}
                  className={`h-7 px-2.5 rounded-full text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer ${
                    memoryLearnEnabled
                      ? 'bg-[var(--rok-accent)]/12 text-[var(--rok-text-primary)]'
                      : 'bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-muted)]'
                  }`}
                >
                  <Zap className="w-3 h-3" />
                  <span>{memoryLearnEnabled ? bi('自动学习: 开', 'Auto-learn: On', lang) : bi('自动学习: 关', 'Auto-learn: Off', lang)}</span>
                </button>
                <button
                  type="button"
                  data-testid="bot-memory-extract-btn"
                  disabled={memoryExtracting}
                  onClick={() => void handleExtractNow()}
                  className="h-7 px-2.5 rounded-full bg-[var(--rok-bg-surface-2)] text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                >
                  {memoryExtracting ? <Loader2 className="w-3 h-3 animate-spin" /> : <Sparkles className="w-3 h-3" />}
                  <span>{bi('立即提炼', 'Extract', lang)}</span>
                </button>
                <button
                  type="button"
                  data-testid="bot-memory-dream-btn"
                  disabled={memoryDreaming}
                  onClick={() => void handleDreamNow()}
                  className="h-7 px-2.5 rounded-full bg-[var(--rok-bg-surface-2)] text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                >
                  {memoryDreaming ? <Loader2 className="w-3 h-3 animate-spin" /> : <Brain className="w-3 h-3" />}
                  <span>{bi('整理', 'Dream', lang)}</span>
                </button>
              </>
            )}
            <button
              type="button"
              data-testid="bot-memory-reload-btn"
              disabled={memoryLoading}
              onClick={loadMemory}
              className="h-7 px-2.5 rounded-full bg-[var(--rok-bg-surface-2)] text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
            >
              <RefreshCw className={`w-3 h-3 ${memoryLoading ? 'animate-spin' : ''}`} />
              <span>{bi('刷新', 'Reload', lang)}</span>
            </button>
          </div>
        </div>

        {memoryError && (
          <div className="px-2.5 py-1.5 rounded-lg bg-[var(--rok-danger)]/10 text-[11.5px] text-[var(--rok-danger)]">
            {memoryError}
          </div>
        )}

        {!memoryReadOnly && (
          <div className="flex items-center justify-between gap-2 flex-wrap px-2.5 py-2 rounded-[10px] bg-[var(--rok-bg-surface-2)]/60 text-[11px]">
            <div className="flex items-center gap-2 flex-wrap">
              <label className="inline-flex items-center gap-1.5 text-[var(--rok-text-secondary)]">
                <span>{bi('全局记忆权限', 'Shared memory', lang)}</span>
                <select
                  data-testid="bot-memory-shared-access"
                  value={memorySharedAccess}
                  onChange={(e) => void handleChangeSharedAccess(e.target.value as 'read_write' | 'read_only' | 'disabled')}
                  className="h-6 px-1.5 rounded-md bg-[var(--rok-bg-card)] border border-[var(--rok-border)] text-[11px] text-[var(--rok-text-primary)]"
                >
                  <option value="read_write">{bi('读写', 'Read & Write', lang)}</option>
                  <option value="read_only">{bi('只读', 'Read-only', lang)}</option>
                  <option value="disabled">{bi('不注入', 'Disabled', lang)}</option>
                </select>
              </label>
              {memoryExternalLabel && memoryExternalLabel !== 'none' && (
                <button
                  type="button"
                  data-testid="bot-memory-ext-toggle"
                  onClick={() => void handleToggleExternal()}
                  className={`h-6 px-2 rounded-full text-[10.5px] font-medium cursor-pointer ${
                    memoryExternalEnabled
                      ? 'bg-[var(--rok-accent)]/12 text-[var(--rok-text-primary)]'
                      : 'bg-[var(--rok-bg-card)] text-[var(--rok-text-muted)]'
                  }`}
                >
                  {memoryExternalLabel}: {memoryExternalEnabled ? bi('开', 'On', lang) : bi('关', 'Off', lang)}
                </button>
              )}
            </div>
            {memoryBudget && (
              <div data-testid="bot-memory-budget" className="flex items-center gap-1.5 font-mono text-[10.5px] text-[var(--rok-text-muted)]">
                <div className="w-16 h-1.5 rounded-full bg-[var(--rok-bg-card)] overflow-hidden">
                  <div
                    className={`h-full rounded-full ${
                      memoryBudget.usagePct >= 85 ? 'bg-[var(--rok-warning)]' : 'bg-[var(--rok-accent)]'
                    }`}
                    style={{ width: `${Math.min(100, memoryBudget.usagePct)}%` }}
                  />
                </div>
                <span className={memoryBudget.usagePct >= 85 ? 'text-[var(--rok-warning)]' : ''}>
                  {memoryBudget.usedChars}/{memoryBudget.budgetChars}
                </span>
              </div>
            )}
          </div>
        )}

        <MarkdownDocumentEditor
          value={memoryContent}
          onChange={setMemoryContent}
          savedValue={savedMemoryContent}
          readOnly={memoryReadOnly}
          readOnlyNotice={
            memoryReadOnly
              ? bi(
                  '当前从旧版 Host 系统上下文提取记忆（只读）。升级 Host 后支持直接编辑保存。',
                  'Showing memory extracted from legacy Host context (read-only). Upgrade Host to edit.',
                  lang,
                )
              : undefined
          }
          loading={memoryLoading}
          saving={memorySaving}
          rows={7}
          textareaTestId="bot-memory-textarea"
          saveBtnTestId="bot-memory-save-btn"
          saveLabel={bi('保存记忆', 'Save Memory', lang)}
          onSave={() => void handleSaveMemory()}
          placeholder={
            memoryLoading
              ? bi('读取记忆中…', 'Loading memory…', lang)
              : memoryReadOnly
                ? bi(
                    '当前连接的旧版 Host 未开放独立记忆接口，且近期上下文中未检测到记忆段落；升级 Host 后可直接读写 Bot 持久记忆。',
                    'Connected legacy Host does not expose the memory API yet and no memory block was found in the active context snapshot. Upgrade Host to view and edit persistent memory.',
                    lang,
                  )
                : bi('暂无记忆内容，可使用 Markdown 编辑并保存…', 'No memory recorded yet. Edit in Markdown and save…', lang)
          }
        />

        {!memoryReadOnly && (
          <StructuredMemoryList
            scope="agent"
            agentId={agentId}
            entries={memoryEntries}
            onRefresh={loadMemory}
            testIdPrefix="bot-memory"
          />
        )}
      </div>

      <div className="p-3.5 rounded-[14px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] flex items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="text-[13px] font-semibold text-[var(--rok-text-primary)]">
            {bi('上下文窗口明细', 'Context Window Inspector', lang)}
          </div>
          <div className="text-[11.5px] font-mono text-[var(--rok-text-muted)] mt-0.5 tabular-nums flex items-center gap-2 flex-wrap">
            <span>{used.toLocaleString()} / {total.toLocaleString()} ({pct}%)</span>
            {(ctx?.workers?.length ?? 0) > 0 && (
              <span
                data-testid="detail-worker-count-pill"
                className="px-1.5 py-0.5 rounded-full bg-[var(--rok-bg-surface-2)] text-[10.5px] font-sans text-[var(--rok-text-secondary)]"
              >
                {bi(`活跃/历史子线程: ${ctx!.workers!.length}`, `Workers: ${ctx!.workers!.length}`, lang)}
              </span>
            )}
          </div>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {ctx?.legacyToolBloat?.recommendSlim && (
            <button
              type="button"
              data-testid="detail-slim-btn"
              disabled={slimming}
              onClick={() => void handleSlim()}
              className="h-7 px-3 rounded-full border border-[var(--rok-border)] bg-[var(--rok-bg-surface-2)] hover:bg-[var(--rok-ripple)] text-[11.5px] font-semibold cursor-pointer shrink-0 disabled:opacity-50"
            >
              {slimming ? bi('瘦身中…', 'Slimming…', lang) : bi('瘦身旧工具', 'Slim tools', lang)}
            </button>
          )}
          <button
            type="button"
            data-testid="detail-compact-btn"
            disabled={compacting}
            onClick={() => void handleCompact()}
            className="h-7 px-3 rounded-full border border-[var(--rok-border)] bg-[var(--rok-bg-surface-2)] hover:bg-[var(--rok-ripple)] text-[11.5px] font-semibold cursor-pointer shrink-0 disabled:opacity-50"
          >
            {compacting ? bi('压缩中…', 'Compacting…', lang) : bi('压缩上下文', 'Compact', lang)}
          </button>
        </div>
      </div>
    </div>
  );
};

export const ComputerSubTab: React.FC<{ agentId: string }> = ({ agentId }) => {
  const lang = useSessionStore((s) => s.lang);
  const agent = useRosterStore((s) => s.agents.find((a) => a.id === agentId) ?? null);
  const openComputerModal = useUiStore((s) => s.openComputerModal);
  const bumpForeverBoxRevision = useUiStore((s) => s.bumpForeverBoxRevision);
  const pushToast = useUiStore((s) => s.pushToast);

  const [box, setBox] = useState<ForeverBoxStatusResponse | null>(null);
  const [vncSrc, setVncSrc] = useState<string>('');
  const [starting, setStarting] = useState(false);

  const handleStatusChange = useCallback(
    (nextBox: ForeverBoxStatusResponse | null, resolvedUrl: string) => {
      setBox(nextBox);
      setVncSrc(resolvedUrl);
    },
    [],
  );

  const handleRefresh = () => {
    bumpForeverBoxRevision(agentId);
  };

  const handleStart = async () => {
    setStarting(true);
    try {
      const res = await api.ensureForeverBox(agentId);
      setBox(res);
      bumpForeverBoxRevision(agentId);
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Failed to start computer', 'danger');
    } finally {
      setStarting(false);
    }
  };

  const handleHandBack = async () => {
    try {
      await api.handBackForeverBox(agentId);
      pushToast(bi('已交还给 Bot', 'Handed back to Bot', lang), 'success');
      bumpForeverBoxRevision(agentId);
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Failed to hand back computer', 'danger');
    }
  };

  const handlePopOut = () => {
    if (!vncSrc) return;
    window.open(vncSrc, '_blank', 'noopener,noreferrer');
  };

  const isDisabledMode = box?.mode === 'none' || box?.state === 'disabled';
  const isRunning = !isDisabledMode && box?.state === 'running';
  const isLiveVnc = isRunning && Boolean(vncSrc);

  return (
    <div data-testid="detail-computer-tab" className="space-y-3">
      <BotScreenPreviewCard
        agentId={agentId}
        agentName={agent?.name ?? 'Bot'}
        onStatusChange={handleStatusChange}
      />

      <div className="rounded-[14px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] p-3 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-[13px] min-w-0">
            <span
              className={`w-2 h-2 rounded-full shrink-0 ${
                isDisabledMode
                  ? 'bg-[var(--rok-text-muted)]/50'
                  : isRunning
                    ? 'bg-[var(--rok-success)]'
                    : box?.state === 'starting'
                      ? 'bg-[var(--rok-warning)] animate-pulse'
                      : box?.state === 'error'
                        ? 'bg-[var(--rok-danger)]'
                        : 'bg-[var(--rok-text-muted)]/50'
              }`}
            />
            <span className="font-semibold text-[var(--rok-text-primary)] truncate">
              {isDisabledMode
                ? bi('已禁用（无 Box 模式）', 'Disabled (No-Box Mode)', lang)
                : box?.mode === 'host' && isRunning
                  ? bi('宿主模式运行中', 'Host Mode Running', lang)
                  : isRunning
                    ? bi('运行中', 'Running', lang)
                    : box?.state === 'starting'
                      ? bi('启动中…', 'Starting…', lang)
                      : box?.state === 'stopped'
                        ? bi('已停止', 'Stopped', lang)
                        : box?.state === 'error'
                          ? bi('连接异常', 'Error', lang)
                          : bi('空闲', 'Idle', lang)}
            </span>
            <span
              data-testid="computer-clipboard-auto-badge"
              className="px-2 py-0.5 rounded-full bg-[var(--rok-bg-surface-2)] text-[10.5px] font-medium text-[var(--rok-text-secondary)] whitespace-nowrap shrink-0"
            >
              {bi('剪贴板自动同步', 'Auto clipboard sync', lang)}
            </span>
          </div>

          <button
            type="button"
            data-testid="computer-refresh-btn"
            onClick={handleRefresh}
            className="w-7 h-7 rounded-full hover:bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)] flex items-center justify-center cursor-pointer shrink-0 transition"
            aria-label={bi('刷新状态', 'Refresh status', lang)}
            title={bi('刷新状态', 'Refresh status', lang)}
          >
            <RefreshCw className="w-3.5 h-3.5" />
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {isRunning ? (
            <>
              <button
                type="button"
                data-testid="computer-open-modal-btn"
                onClick={() => openComputerModal(agentId, { initialInteractive: false })}
                className="h-8 px-3.5 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-[12px] font-semibold inline-flex items-center gap-1.5 cursor-pointer hover:opacity-90 transition"
              >
                <Monitor className="w-3.5 h-3.5" />
                <span>{bi('打开云电脑', 'Open Computer', lang)}</span>
              </button>

              <button
                type="button"
                data-testid="computer-tab-takeover-btn"
                onClick={() => openComputerModal(agentId, { initialInteractive: true })}
                className="h-8 px-3 rounded-full bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-primary)] hover:bg-[var(--rok-border)] text-[12px] font-semibold inline-flex items-center gap-1.5 cursor-pointer transition"
              >
                <Hand className="w-3.5 h-3.5" />
                <span>{bi('接管控制', 'Take Control', lang)}</span>
              </button>

              <button
                type="button"
                data-testid="computer-handback-btn"
                onClick={() => void handleHandBack()}
                className="h-8 px-3 rounded-full bg-[var(--rok-bg-surface-2)] hover:bg-[var(--rok-border)] text-[12px] font-medium inline-flex items-center gap-1.5 cursor-pointer transition"
              >
                <Undo2 className="w-3.5 h-3.5" />
                <span>{bi('交还给 Bot', 'Hand back', lang)}</span>
              </button>

              {isLiveVnc && (
                <button
                  type="button"
                  data-testid="computer-popout-btn"
                  onClick={handlePopOut}
                  aria-label={bi('在新窗口打开', 'Open in new window', lang)}
                  title={bi('在新窗口打开', 'Open in new window', lang)}
                  className="ml-auto w-8 h-8 rounded-full bg-[var(--rok-bg-surface-2)] hover:bg-[var(--rok-border)] flex items-center justify-center cursor-pointer transition"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                </button>
              )}
            </>
          ) : (
            <button
              type="button"
              data-testid="computer-open-vnc-btn"
              disabled={starting}
              onClick={() => void handleStart()}
              className="w-full h-9 px-4 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-[13px] font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer hover:opacity-90 transition disabled:opacity-50"
            >
              <Play className="w-3.5 h-3.5 fill-current" />
              <span>{starting ? bi('启动中…', 'Starting…', lang) : bi('启动云电脑', 'Start Computer', lang)}</span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
};

export const CanvasSubTab: React.FC<{ agentId: string }> = ({ agentId }) => {
  const lang = useSessionStore((s) => s.lang);
  const activeAccount = useSessionStore((s) => s.activeAccount);
  const isAdmin = isAdminAccount(activeAccount);
  const pushToast = useUiStore((s) => s.pushToast);
  const taskProgressRevision = useUiStore((s) => s.taskProgressRevision);
  const [canvases, setCanvases] = useState<CanvasMetadata[]>([]);
  const [viewerCanvas, setViewerCanvas] = useState<CanvasMetadata | null>(null);
  const [copiedCanvasId, setCopiedCanvasId] = useState<string | null>(null);
  const loadSeqRef = useRef(0);

  useEffect(() => {
    return () => {
      loadSeqRef.current += 1;
    };
  }, []);

  const load = useCallback(() => {
    const seq = ++loadSeqRef.current;
    void api
      .listCanvases(agentId)
      .then((r) => {
        if (seq === loadSeqRef.current) setCanvases(r.canvases ?? []);
      })
      .catch(() => {
        if (seq === loadSeqRef.current) setCanvases([]);
      });
  }, [agentId]);

  useEffect(() => {
    load();
    return () => {
      loadSeqRef.current += 1;
    };
  }, [load, taskProgressRevision]);

  const resolvePublicCanvasUrl = (publicUrl: string): string => {
    if (/^https?:\/\//i.test(publicUrl)) return publicUrl;
    const base =
      activeAccount?.gatewayUrl?.replace(/\/+$/, '') ||
      (typeof window !== 'undefined' && window.location.protocol.startsWith('http')
        ? window.location.origin
        : '');
    return base ? `${base}${publicUrl.startsWith('/') ? publicUrl : `/${publicUrl}`}` : publicUrl;
  };

  const handleCopyPublicUrl = async (c: CanvasMetadata) => {
    if (!c.publicUrl) return;
    const fullUrl = resolvePublicCanvasUrl(c.publicUrl);
    try {
      await copyTextToClipboard(fullUrl);
      setCopiedCanvasId(c.id);
      setTimeout(() => setCopiedCanvasId((cur) => (cur === c.id ? null : cur)), 1500);
      pushToast(bi('已复制公开链接', 'Public URL copied', lang), 'success');
    } catch {
      pushToast(bi('复制失败', 'Copy failed', lang), 'danger');
    }
  };

  return (
    <div data-testid="detail-canvas-tab" className="space-y-2.5 pt-3 border-t border-[var(--rok-border-subtle)]">
      <div className="px-0.5 flex items-center justify-between text-[12px] font-medium text-[var(--rok-text-muted)]">
        <span>{bi('交互式画布', 'Interactive Canvases', lang)}</span>
        <span className="tabular-nums">{canvases.length}</span>
      </div>
      {canvases.length === 0 ? (
        <div className="py-5 rounded-[14px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] text-center text-[12.5px] text-[var(--rok-text-muted)]">
          {bi('暂无交互式画布', 'No canvases yet', lang)}
        </div>
      ) : (
        <div className="rounded-[14px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] divide-y divide-[var(--rok-border-subtle)] overflow-hidden">
          {canvases.map((c) => (
            <div
              key={c.id}
              className="px-3.5 py-2.5 flex items-center justify-between gap-2 hover:bg-[var(--rok-bg-surface-2)]/40 transition"
            >
              <button
                type="button"
                onClick={() => setViewerCanvas(c)}
                className="flex-1 text-left min-w-0 cursor-pointer"
              >
                <div className="text-[13.5px] font-medium text-[var(--rok-text-primary)] truncate">
                  {c.title || c.id}
                </div>
                <div className="text-[11px] text-[var(--rok-text-muted)] inline-flex items-center gap-1 mt-0.5">
                  {c.visibility === 'public' ? <Globe className="w-3 h-3" /> : <Lock className="w-3 h-3" />}
                  <span>{c.visibility === 'public' ? bi('公开链接', 'Public', lang) : bi('仅自己可见', 'Private', lang)}</span>
                </div>
              </button>
              <div className="flex items-center gap-1 shrink-0">
                {c.visibility === 'public' && c.publicUrl && (
                  <button
                    type="button"
                    data-testid="canvas-copy-public-url"
                    onClick={() => void handleCopyPublicUrl(c)}
                    className="w-7 h-7 rounded-full hover:bg-[var(--rok-bg-surface-2)] flex items-center justify-center cursor-pointer"
                    title={bi('复制公开链接', 'Copy Public Link', lang)}
                    aria-label={bi('复制公开链接', 'Copy Public Link', lang)}
                  >
                    {copiedCanvasId === c.id ? (
                      <Check className="w-3.5 h-3.5 text-[var(--rok-success)]" />
                    ) : (
                      <Copy className="w-3.5 h-3.5" />
                    )}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setViewerCanvas(c)}
                  className="w-7 h-7 rounded-full hover:bg-[var(--rok-bg-surface-2)] flex items-center justify-center cursor-pointer"
                  title={bi('打开画布', 'Open Canvas', lang)}
                  aria-label={bi('打开画布', 'Open Canvas', lang)}
                >
                  <Eye className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => void api.deleteCanvas(c.id).then(load)}
                  className="w-7 h-7 rounded-full hover:bg-[var(--rok-danger)]/10 text-[var(--rok-danger)] flex items-center justify-center cursor-pointer"
                  title={bi('删除画布', 'Delete Canvas', lang)}
                  aria-label={bi('删除画布', 'Delete Canvas', lang)}
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {viewerCanvas && (
        <CanvasViewerModal
          open
          canvasId={viewerCanvas.id}
          initialTitle={viewerCanvas.title}
          initialUrl={viewerCanvas.appUrl}
          onClose={() => setViewerCanvas(null)}
          onUpdated={load}
        />
      )}
    </div>
  );
};

const CUA_TOOLS: ReadonlyArray<{ id: string; zh: string; en: string; mutating?: boolean }> = [
  { id: 'computer_observe', zh: '屏幕观测与 UI 树', en: 'Observe & UI Tree' },
  { id: 'computer_zoom', zh: '区域放大检查', en: 'Zoom Region' },
  { id: 'computer_act', zh: '执行/批量动作', en: 'Act / Batch Actions', mutating: true },
  { id: 'computer_window', zh: '窗口、应用与剪贴板', en: 'Windows, Apps & Clipboard', mutating: true },
  { id: 'computer_displays', zh: '查询显示器拓扑', en: 'List Displays' },
  { id: 'computer_permissions', zh: '查询系统权限', en: 'Check Permissions' },
];

export const BotToolsSubTab: React.FC<{ agentId: string }> = ({ agentId }) => {
  const lang = useSessionStore((s) => s.lang);
  const openConnectors = useUiStore((s) => s.openConnectors);
  const pushToast = useUiStore((s) => s.pushToast);

  const [botPerms, setBotPerms] = useState<BotToolPermissions | null>(
    () => getBotDetailCacheValue<BotToolPermissions>(detailCacheKeys.toolPerms(agentId)) ?? null,
  );
  const [connectors, setConnectors] = useState<InstalledConnector[]>(
    () => getBotDetailCacheValue<InstalledConnector[]>(detailCacheKeys.connectors()) ?? [],
  );
  const [expandedConnectors, setExpandedConnectors] = useState<Record<string, boolean>>({
    computer: true,
    'cua-driver': true,
  });

  useEffect(() => {
    let cancelled = false;
    const permsKey = detailCacheKeys.toolPerms(agentId);
    const cachedPerms = getBotDetailCacheValue<BotToolPermissions>(permsKey);
    if (cachedPerms) setBotPerms(cachedPerms);
    void fetchWithSwr(permsKey, () => api.getBotToolPermissions(agentId))
      .then((res) => {
        if (!cancelled) setBotPerms(res);
      })
      .catch(() => {
        if (!cancelled && !cachedPerms) {
          setBotPerms({ agentId, defaultLevel: 'ask', tools: {}, connectors: {} });
        }
      });

    const connKey = detailCacheKeys.connectors();
    const cachedConns = getBotDetailCacheValue<InstalledConnector[]>(connKey);
    if (cachedConns) setConnectors(cachedConns);
    void fetchWithSwr(connKey, () => api.listConnectors())
      .then((res) => {
        if (!cancelled) setConnectors(res);
      })
      .catch(() => {
        if (!cancelled && !cachedConns) setConnectors([]);
      });
    return () => {
      cancelled = true;
    };
  }, [agentId]);

  const persistPerms = async (
    next: BotToolPermissions,
    patch: {
      defaultLevel?: ToolPermissionLevel;
      connectors?: Record<string, ToolPermissionLevel | 'inherit'>;
      tools?: Record<string, ToolPermissionLevel | 'inherit'>;
    },
  ) => {
    setBotPerms(next);
    setBotDetailCache(detailCacheKeys.toolPerms(agentId), next);
    try {
      const saved = await api.updateBotToolPermissions(agentId, patch);
      if (saved) {
        setBotPerms(saved);
        setBotDetailCache(detailCacheKeys.toolPerms(agentId), saved);
      }
    } catch (err) {
      pushToast(err instanceof Error ? err.message : bi('权限保存失败', 'Failed to save permissions', lang), 'danger');
    }
  };

  const handleConnectorLevel = (cid: string, lvl: ToolPermissionLevel) => {
    if (!botPerms) return;
    const isCua = cid === 'computer' || cid === 'cua-driver';
    const nextConnectors: Record<string, ToolPermissionLevel> = {
      ...botPerms.connectors,
      [cid]: lvl,
    };
    const connectorsPatch: Record<string, ToolPermissionLevel | 'inherit'> = {
      [cid]: lvl,
    };
    if (cid === 'computer') {
      delete nextConnectors['cua-driver'];
      connectorsPatch['cua-driver'] = 'inherit';
    }
    const nextTools: Record<string, ToolPermissionLevel> = { ...(botPerms.tools ?? {}) };
    const toolsPatch: Record<string, ToolPermissionLevel | 'inherit'> = {};
    const childKeys = isCua
      ? [...CUA_TOOLS.map((t) => t.id), 'computer_driver']
      : Object.keys(botPerms.tools ?? {}).filter((k) => {
          const safeCid = cid.replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^[_-]+|[_-]+$/g, '') || 'conn';
          return (
            k.startsWith(`${cid}:`) ||
            k.startsWith(`${cid}__`) ||
            k.startsWith(`conn_${cid}__`) ||
            k.startsWith(`conn_${safeCid}__`)
          );
        });
    for (const k of childKeys) {
      if (k in nextTools) {
        delete nextTools[k];
        toolsPatch[k] = 'inherit';
      }
    }
    void persistPerms(
      { ...botPerms, connectors: nextConnectors, tools: nextTools },
      {
        connectors: connectorsPatch,
        ...(Object.keys(toolsPatch).length > 0 ? { tools: toolsPatch } : {}),
      },
    );
  };

  const handleToolOverride = (toolId: string, rawVal: string) => {
    if (!botPerms) return;
    const nextTools = { ...(botPerms.tools ?? {}) };
    const patchVal: ToolPermissionLevel | 'inherit' =
      rawVal === 'inherit' ? 'inherit' : (rawVal as ToolPermissionLevel);
    if (rawVal === 'inherit') {
      delete nextTools[toolId];
    } else {
      nextTools[toolId] = rawVal as ToolPermissionLevel;
    }
    void persistPerms(
      { ...botPerms, tools: nextTools },
      { tools: { [toolId]: patchVal } },
    );
  };

  const connectorIds = ['computer', ...connectors.map((c) => c.id).filter((id) => id !== 'computer' && id !== 'cua-driver')];

  return (
    <div data-testid="detail-tools-tab" className="space-y-3">
      <div className="p-3.5 rounded-[16px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] flex items-center justify-between gap-2">
        <div>
          <div className="text-[13.5px] font-semibold">
            {bi('连接器与内置电脑控制', 'Connectors & Computer Control', lang)}
          </div>
          <div className="text-[11.5px] text-[var(--rok-text-muted)]">
            {bi('管理应用授权与原生桌面操控权限', 'Manage apps & native desktop control', lang)}
          </div>
        </div>
        <button
          type="button"
          data-testid="detail-open-connectors-btn"
          onClick={() => openConnectors('permissions')}
          className="h-8 px-3 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-xs font-semibold flex items-center gap-1 cursor-pointer shrink-0"
        >
          <Plug className="w-3.5 h-3.5" />
          <span>{bi('管理应用', 'Manage', lang)}</span>
        </button>
      </div>

      {botPerms && (
        <div className="p-3.5 rounded-[16px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-bold uppercase text-[var(--rok-text-secondary)]">
              {bi('工具执行权限策略', 'Tool Permission Matrix', lang)}
            </span>
            <RokBotSelect
              size="pill"
              testId="bot-tools-default-level"
              value={botPerms.defaultLevel}
              options={[
                { value: 'allow', label: bi('默认允许', 'Default: Allow', lang) },
                { value: 'ask', label: bi('默认询问', 'Default: Ask', lang) },
                { value: 'deny', label: bi('默认拒绝', 'Default: Deny', lang) },
              ]}
              onChange={(val) =>
                void persistPerms(
                  { ...botPerms, defaultLevel: val as ToolPermissionLevel },
                  { defaultLevel: val as ToolPermissionLevel },
                )
              }
              className="rounded-lg"
            />
          </div>

          <div className="divide-y divide-[var(--rok-border-subtle)]">
            {connectorIds.map((cid) => {
              const isCua = cid === 'computer' || cid === 'cua-driver';
              const lvl = isCua
                ? (botPerms.connectors['computer'] ?? botPerms.connectors['cua-driver'] ?? botPerms.defaultLevel)
                : (botPerms.connectors[cid] ?? botPerms.defaultLevel);
              const connObj = connectors.find((c) => c.id === cid);
              const friendlyName = isCua
                ? bi('内置电脑控制 (Native CUA)', 'Native Computer Control (CUA)', lang)
                : connObj?.name || cid;
              const extraTools = Object.keys(botPerms.tools ?? {}).filter(
                (t) => !isCua && t.startsWith(`${cid}:`),
              );
              const hasSubTools = isCua || extraTools.length > 0;
              const expanded = Boolean(expandedConnectors[cid]);

              return (
                <div key={cid} className="py-2.5 first:pt-0 last:pb-0 space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <button
                      type="button"
                      disabled={!hasSubTools}
                      onClick={() =>
                        setExpandedConnectors((prev) => ({ ...prev, [cid]: !prev[cid] }))
                      }
                      className="flex items-center gap-1.5 min-w-0 text-left cursor-pointer disabled:cursor-default"
                    >
                      {hasSubTools && (
                        <ChevronDown
                          className={`w-3.5 h-3.5 text-[var(--rok-text-muted)] shrink-0 transition-transform ${
                            expanded ? '' : '-rotate-90'
                          }`}
                        />
                      )}
                      <span className="text-[12.5px] font-semibold text-[var(--rok-text-primary)] truncate">
                        {friendlyName}
                      </span>
                    </button>
                    <div
                      data-testid={`bot-connector-perm-${cid}`}
                      aria-label={friendlyName}
                      className="inline-flex p-0.5 rounded-[9px] bg-[var(--rok-bg-surface-2)] shrink-0"
                    >
                      {(['allow', 'ask', 'deny'] as const).map((opt) => (
                        <button
                          key={opt}
                          type="button"
                          onClick={() => handleConnectorLevel(cid, opt)}
                          className={`h-6 px-2 rounded-[7px] text-[10.5px] font-semibold cursor-pointer transition ${
                            lvl === opt
                              ? 'bg-[var(--rok-bg-card)] text-[var(--rok-text-primary)] shadow-xs'
                              : 'text-[var(--rok-text-muted)] hover:text-[var(--rok-text-primary)]'
                          }`}
                        >
                          {opt === 'allow' ? bi('允许', 'Allow', lang) : opt === 'ask' ? bi('询问', 'Ask', lang) : bi('拒绝', 'Deny', lang)}
                        </button>
                      ))}
                    </div>
                  </div>

                  {hasSubTools && expanded && (
                    <div
                      data-testid={`bot-tool-overrides-${cid}`}
                      className="pl-4 space-y-1.5 pt-1 border-l border-[var(--rok-border-subtle)] ml-1.5"
                    >
                      {isCua &&
                        CUA_TOOLS.map((tool) => {
                          const override = botPerms.tools?.[tool.id];
                          return (
                            <div
                              key={tool.id}
                              className="flex items-center justify-between gap-2 text-[11.5px]"
                            >
                              <div className="min-w-0">
                                <span className="font-mono text-[var(--rok-text-primary)] truncate block">
                                  {tool.id}
                                </span>
                                <span className="text-[10.5px] text-[var(--rok-text-muted)]">
                                  {bi(tool.zh, tool.en, lang)}
                                  {tool.mutating
                                    ? ` · ${bi('变更操作', 'Mutating', lang)}`
                                    : ` · ${bi('只读', 'Read-only', lang)}`}
                                </span>
                              </div>
                              <RokBotSelect
                                size="pill"
                                testId={`bot-tool-perm-${tool.id}`}
                                value={override ?? 'inherit'}
                                options={[
                                  { value: 'inherit', label: bi('跟随连接器', 'Inherit', lang) },
                                  { value: 'allow', label: bi('允许', 'Allow', lang) },
                                  { value: 'ask', label: bi('询问', 'Ask', lang) },
                                  { value: 'deny', label: bi('拒绝', 'Deny', lang) },
                                ]}
                                onChange={(val) => handleToolOverride(tool.id, val)}
                                className="h-6 rounded-md text-[11px] shrink-0"
                              />
                            </div>
                          );
                        })}

                      {!isCua &&
                        extraTools.map((toolId) => (
                          <div
                            key={toolId}
                            className="flex items-center justify-between gap-2 text-[11.5px]"
                          >
                            <span className="font-mono truncate">{toolId}</span>
                            <RokBotSelect
                              size="pill"
                              testId={`bot-tool-perm-${toolId}`}
                              value={botPerms.tools?.[toolId] ?? 'inherit'}
                              options={[
                                { value: 'inherit', label: bi('跟随连接器', 'Inherit', lang) },
                                { value: 'allow', label: bi('允许', 'Allow', lang) },
                                { value: 'ask', label: bi('询问', 'Ask', lang) },
                                { value: 'deny', label: bi('拒绝', 'Deny', lang) },
                              ]}
                              onChange={(val) => handleToolOverride(toolId, val)}
                              className="h-6 rounded-md text-[11px] shrink-0"
                            />
                          </div>
                        ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
};
