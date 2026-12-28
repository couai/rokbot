import React, { useEffect, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Check,
  DatabaseBackup,
  Monitor,
  Moon,
  Palette,
  Sparkles,
  Sun,
  Upload,
} from 'lucide-react';
import { BOT_AVATAR_STYLES, type BotAvatarStyleId } from '@rokbot/design-tokens';
import { RokBotLivingAvatar } from '@/components/common/LivingAvatar';
import { isSimplifiedChinese } from '@rokbot/protocol';
import { bi } from '@/lib/i18n';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';
import { Modal } from './Modal';

export function getOnboardingStorageKey(accountId?: string | null): string {
  return `rokbot.onboarding.done:${accountId || 'browser'}`;
}

export function isOnboardingCompleted(accountId?: string | null): boolean {
  try {
    return localStorage.getItem(getOnboardingStorageKey(accountId)) === '1';
  } catch {
    return true;
  }
}

export function markOnboardingCompleted(accountId?: string | null): void {
  try {
    localStorage.setItem(getOnboardingStorageKey(accountId), '1');
  } catch {
    // ignore
  }
}

type MigratePkgSummary = {
  id: string;
  label?: string;
  status?: string;
  counts?: Record<string, number>;
};

const STYLE_CHOICES: Array<{ id: BotAvatarStyleId; zh: string; en: string }> =
  BOT_AVATAR_STYLES.map((st) => ({ id: st.id, zh: st.nameZh, en: st.nameEn }));

export const OnboardingTour: React.FC = () => {
  const open = useUiStore((s) => s.onboardingOpen);
  const setOpen = useUiStore((s) => s.setOnboardingOpen);
  const openSettings = useUiStore((s) => s.openSettings);
  const defaultBotAvatarStyle = useUiStore((s) => s.defaultBotAvatarStyle);
  const setDefaultBotAvatarStyle = useUiStore((s) => s.setDefaultBotAvatarStyle);
  const pushToast = useUiStore((s) => s.pushToast);

  const lang = useSessionStore((s) => s.lang);
  const appearance = useSessionStore((s) => s.appearance);
  const setAppearance = useSessionStore((s) => s.setAppearance);
  const setLocaleMode = useSessionStore((s) => s.setLocaleMode);
  const activeAccount = useSessionStore((s) => s.activeAccount);
  const loadAgents = useRosterStore((s) => s.loadAgents);

  const [step, setStep] = useState(0);
  const [packages, setPackages] = useState<MigratePkgSummary[]>([]);
  const [importingId, setImportingId] = useState<string | null>(null);
  const [importedIds, setImportedIds] = useState<string[]>([]);
  const [uploading, setUploading] = useState(false);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    void api
      .getMigrateInfo()
      .then((info) => {
        if (cancelled) return;
        const list = Array.isArray((info as { packages?: unknown[] })?.packages)
          ? ((info as { packages: MigratePkgSummary[] }).packages ?? [])
          : [];
        setPackages(list.filter((p) => p?.id && p.status !== 'imported'));
      })
      .catch(() => {
        if (!cancelled) setPackages([]);
      });
    return () => {
      cancelled = true;
    };
  }, [open]);

  const finishTour = () => {
    markOnboardingCompleted(activeAccount?.id);
    setStep(0);
    setOpen(false);
  };

  const handleSelectStyle = (styleId: BotAvatarStyleId) => {
    setDefaultBotAvatarStyle(styleId);
    useRosterStore.setState((s) => ({
      agents: s.agents.map((a) => (a.isGroup ? a : ({ ...a, avatarStyle: styleId } as typeof a))),
    }));
    const session = useSessionStore.getState();
    if (session.authenticated) {
      void session.updateHostSettings({ defaultBotAvatarStyle: styleId }).catch(() => undefined);
    }
  };

  const handleQuickImport = async (pkg: MigratePkgSummary) => {
    if (importingId) return;
    setImportingId(pkg.id);
    try {
      const preview = await api.previewMigratePackage(pkg.id);
      const botsRaw = Array.isArray((preview as { bots?: unknown[] })?.bots)
        ? ((preview as { bots: Array<{ key?: string; id?: string }> }).bots ?? [])
        : [];
      const botsSelection: Record<string, unknown> = {};
      for (const b of botsRaw) {
        const k = b.key || b.id;
        if (k) {
          botsSelection[k] = {
            include: true,
            conflict: 'skip',
            memory: true,
            skills: true,
            routines: true,
            chat: true,
            avatar: true,
          };
        }
      }
      await api.importMigratePackage(pkg.id, {
        conflict: 'skip',
        userMemory: true,
        skills: [],
        bots: botsSelection,
      });
      setImportedIds((prev) => [...prev, pkg.id]);
      setPackages((prev) => prev.filter((p) => p.id !== pkg.id));
      void loadAgents();
      pushToast(bi('已成功从 Grok Bot 导入数据', 'Imported from Grok Bot', lang), 'success');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : bi('导入失败', 'Import failed', lang), 'danger');
    } finally {
      setImportingId(null);
    }
  };

  const handleUploadFile = async (file: File) => {
    setUploading(true);
    try {
      await api.uploadMigratePackage(file);
      const info = await api.getMigrateInfo();
      const list = Array.isArray((info as { packages?: unknown[] })?.packages)
        ? ((info as { packages: MigratePkgSummary[] }).packages ?? [])
        : [];
      setPackages(list.filter((p) => p?.id && p.status !== 'imported'));
      pushToast(bi('迁移包已上传，点击「一键导入」即可完成', 'Package uploaded — ready to import', lang), 'success');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : bi('上传失败', 'Upload failed', lang), 'danger');
    } finally {
      setUploading(false);
    }
  };

  if (!open) return null;

  const totalSteps = 4;
  const isLast = step === totalSteps - 1;

  return (
    <Modal
      open={open}
      onClose={finishTour}
      title={bi('欢迎使用 RokBot', 'Welcome to RokBot', lang)}
      testId="onboarding-tour-modal"
      maxWidthClass="max-w-xl"
    >
      <div className="p-5 space-y-5">
        {/* Progress bar */}
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-1.5">
            {Array.from({ length: totalSteps }).map((_, idx) => (
              <button
                key={idx}
                type="button"
                onClick={() => setStep(idx)}
                aria-label={`Step ${idx + 1}`}
                className={`h-1.5 rounded-full transition-all cursor-pointer ${
                  idx === step
                    ? 'w-7 bg-[var(--rok-accent)]'
                    : idx < step
                      ? 'w-3 bg-[var(--rok-text-primary)]/40'
                      : 'w-2 bg-[var(--rok-border)]'
                }`}
              />
            ))}
          </div>
          <span className="text-xs font-mono text-[var(--rok-text-muted)]">
            {step + 1} / {totalSteps}
          </span>
        </div>

        {/* Step 1: Welcome Hero */}
        {step === 0 && (
          <div className="p-6 rounded-[20px] bg-[var(--rok-bg-paper)] border border-[var(--rok-border-subtle)] text-center space-y-4">
            <div className="flex items-center justify-center gap-3">
              <RokBotLivingAvatar id="onb-a" name="A" avatarShape="clover" avatarColor="#1084FE" avatarStyle={defaultBotAvatarStyle} size={46} />
              <RokBotLivingAvatar id="onb-b" name="B" avatarShape="cloud" avatarColor="#F59E0B" avatarStyle={defaultBotAvatarStyle} size={56} />
              <RokBotLivingAvatar id="onb-c" name="C" avatarShape="heart" avatarColor="#EC4899" avatarStyle={defaultBotAvatarStyle} size={46} />
            </div>
            <div className="space-y-1.5">
              <h3 className="text-[19px] font-bold text-[var(--rok-text-primary)]">
                {bi('你的全天候私有 AI 团队', 'Your Private Always-On AI Team', lang)}
              </h3>
              <p className="text-[13.5px] leading-relaxed text-[var(--rok-text-secondary)] max-w-md mx-auto">
                {bi(
                  '接下来只需 30 秒，帮你设置外观主题、Bot 动态图标风格，并可一键从 Grok Bot 迁移历史数据。',
                  'Take 30 seconds to personalize your theme, Bot style, and optionally import your data from Grok Bot.',
                  lang,
                )}
              </p>
            </div>
          </div>
        )}

        {/* Step 2: Theme, Language & Bot Avatar Style */}
        {step === 1 && (
          <div className="space-y-4" data-testid="onboarding-style-step">
            <div className="p-4 rounded-[16px] bg-[var(--rok-bg-paper)] border border-[var(--rok-border-subtle)] space-y-3">
              <div className="flex items-center justify-between gap-3">
                <span className="inline-flex items-center gap-1.5 text-[13px] font-semibold">
                  <Palette className="w-4 h-4" />
                  <span>{bi('外观主题', 'Theme', lang)}</span>
                </span>
                <div className="inline-flex p-0.5 rounded-full bg-[var(--rok-bg-surface-2)] text-[12px]">
                  {(
                    [
                      { id: 'auto', zh: '跟随系统', en: 'System', icon: Monitor },
                      { id: 'light', zh: '浅色', en: 'Light', icon: Sun },
                      { id: 'dark', zh: '深色', en: 'Dark', icon: Moon },
                    ] as const
                  ).map(({ id, zh, en, icon: Icon }) => {
                    const active = appearance === id;
                    return (
                      <button
                        key={id}
                        type="button"
                        onClick={() => setAppearance(id)}
                        className={`h-7 px-3 rounded-full inline-flex items-center gap-1 font-medium cursor-pointer transition ${
                          active
                            ? 'bg-[var(--rok-bg-card)] text-[var(--rok-text-primary)] shadow-xs'
                            : 'text-[var(--rok-text-muted)] hover:text-[var(--rok-text-primary)]'
                        }`}
                      >
                        <Icon className="w-3.5 h-3.5" />
                        <span>{bi(zh, en, lang)}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="flex items-center justify-between gap-3 pt-2 border-t border-[var(--rok-border-subtle)]">
                <span className="text-[13px] font-semibold">{bi('界面语言', 'Language', lang)}</span>
                <div className="inline-flex p-0.5 rounded-full bg-[var(--rok-bg-surface-2)] text-[12px]">
                  <button
                    type="button"
                    onClick={() => setLocaleMode('zh')}
                    className={`h-7 px-3 rounded-full font-medium cursor-pointer transition ${
                      isSimplifiedChinese(lang) ? 'bg-[var(--rok-bg-card)] text-[var(--rok-text-primary)] shadow-xs' : 'text-[var(--rok-text-muted)]'
                    }`}
                  >
                    简体中文
                  </button>
                  <button
                    type="button"
                    onClick={() => setLocaleMode('en')}
                    className={`h-7 px-3 rounded-full font-medium cursor-pointer transition ${
                      lang === 'en' ? 'bg-[var(--rok-bg-card)] text-[var(--rok-text-primary)] shadow-xs' : 'text-[var(--rok-text-muted)]'
                    }`}
                  >
                    English
                  </button>
                </div>
              </div>
            </div>

            <div className="space-y-2">
              <div className="text-[13px] font-semibold px-0.5">
                {bi('选择默认 Bot 图标风格', 'Choose Default Bot Style', lang)}
              </div>
              <div className="grid grid-cols-3 gap-2.5">
                {STYLE_CHOICES.map((st) => {
                  const selected = defaultBotAvatarStyle === st.id;
                  return (
                    <button
                      key={st.id}
                      type="button"
                      data-testid={`onboarding-style-${st.id}`}
                      onClick={() => handleSelectStyle(st.id)}
                      className={`relative p-3 rounded-[14px] border flex flex-col items-center gap-1.5 cursor-pointer transition ${
                        selected
                          ? 'border-[var(--rok-text-primary)]/40 bg-[var(--rok-bg-card)] shadow-xs'
                          : 'border-[var(--rok-border-subtle)] bg-[var(--rok-bg-paper)] hover:border-[var(--rok-border)]'
                      }`}
                    >
                      {selected && (
                        <span className="absolute top-1.5 right-1.5 w-4 h-4 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] flex items-center justify-center">
                          <Check className="w-2.5 h-2.5" />
                        </span>
                      )}
                      <RokBotLivingAvatar
                        id={`onb-st-${st.id}`}
                        name={st.zh}
                        avatarStyle={st.id}
                        avatarColor="#1084FE"
                        size={38}
                      />
                      <span className="text-[12px] font-medium">{bi(st.zh, st.en, lang)}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
        )}

        {/* Step 3: Grok Bot Migration */}
        {step === 2 && (
          <div className="space-y-3.5" data-testid="onboarding-migrate-step">
            <div className="p-4 rounded-[18px] bg-[var(--rok-bg-paper)] border border-[var(--rok-border-subtle)] space-y-2.5">
              <div className="flex items-center gap-2 text-[14.5px] font-semibold">
                <DatabaseBackup className="w-4.5 h-4.5 text-[var(--rok-text-primary)]" />
                <span>{bi('从 Grok Bot 导入数据', 'Import from Grok Bot', lang)}</span>
              </div>
              <p className="text-[12.5px] leading-relaxed text-[var(--rok-text-secondary)]">
                {bi(
                  '可一键迁移你在 Grok Bot 中的 Bot、对话记录、例行任务、群组与头像，跳过同名不覆盖现有内容。',
                  'Bring your Bots, chats, routines, groups, and avatars over from Grok Bot in one click.',
                  lang,
                )}
              </p>

              {importedIds.length > 0 && (
                <div className="px-3 py-2 rounded-[10px] bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 text-[12px] font-medium inline-flex items-center gap-1.5">
                  <Check className="w-3.5 h-3.5" />
                  <span>{bi('已完成导入！Bot 列表将自动刷新', 'Import complete — refreshing Bots', lang)}</span>
                </div>
              )}

              {packages.length > 0 ? (
                <div className="space-y-2 pt-1">
                  {packages.map((pkg) => {
                    const c = pkg.counts ?? {};
                    return (
                      <div
                        key={pkg.id}
                        className="p-3 rounded-[14px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] flex items-center justify-between gap-3"
                      >
                        <div className="min-w-0">
                          <div className="text-[13px] font-semibold truncate">
                            {pkg.label || bi('Grok Bot 迁移包', 'Grok Bot Package', lang)}
                          </div>
                          <div className="text-[11.5px] text-[var(--rok-text-muted)] mt-0.5">
                            {c.bots ?? 0} {bi('个 Bot', 'Bots', lang)} · {c.chatMessages ?? 0} {bi('条消息', 'messages', lang)}
                            {c.groups ? ` · ${c.groups} ${bi('个群组', 'groups', lang)}` : ''}
                          </div>
                        </div>
                        <button
                          type="button"
                          disabled={Boolean(importingId)}
                          onClick={() => void handleQuickImport(pkg)}
                          className="h-8 px-3.5 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-[12px] font-semibold cursor-pointer shrink-0 disabled:opacity-50"
                        >
                          {importingId === pkg.id ? bi('导入中…', 'Importing…', lang) : bi('一键导入', 'Import', lang)}
                        </button>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="text-[12px] text-[var(--rok-text-muted)] pt-1">
                  {bi(
                    '当前未检测到待导入的本机 Grok Bot 迁移包，你也可以上传导出文件或稍后在「设置 → 数据与迁移」中导入。',
                    'No pending Grok Bot package detected yet. You can upload an export file or import anytime in Settings → Data & Migration.',
                    lang,
                  )}
                </div>
              )}

              <div className="flex flex-wrap gap-2 pt-2">
                <label className="h-8 px-3.5 rounded-full border border-[var(--rok-border)] bg-[var(--rok-bg-card)] hover:bg-[var(--rok-bg-surface-2)] text-[12px] font-medium inline-flex items-center gap-1.5 cursor-pointer transition">
                  <Upload className="w-3.5 h-3.5" />
                  <span>{uploading ? bi('上传中…', 'Uploading…', lang) : bi('上传迁移包 (.zip/.json)', 'Upload package', lang)}</span>
                  <input
                    type="file"
                    accept=".zip,.json,application/zip,application/json"
                    className="hidden"
                    disabled={uploading}
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      e.target.value = '';
                      if (f) void handleUploadFile(f);
                    }}
                  />
                </label>
                <button
                  type="button"
                  data-testid="onboarding-open-migrate-btn"
                  onClick={() => {
                    finishTour();
                    openSettings('migrate');
                  }}
                  className="h-8 px-3.5 rounded-full border border-[var(--rok-border)] bg-[var(--rok-bg-card)] hover:bg-[var(--rok-bg-surface-2)] text-[12px] font-medium cursor-pointer transition"
                >
                  {bi('打开完整迁移设置', 'Open Migration Settings', lang)}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Step 4: Ready */}
        {step === 3 && (
          <div className="p-6 rounded-[20px] bg-[var(--rok-bg-paper)] border border-[var(--rok-border-subtle)] text-center space-y-3">
            <div className="w-12 h-12 rounded-2xl bg-[var(--rok-bg-surface-2)] mx-auto flex items-center justify-center">
              <Sparkles className="w-6 h-6 text-[var(--rok-text-primary)]" />
            </div>
            <h3 className="text-[18px] font-bold text-[var(--rok-text-primary)]">
              {bi('一切准备就绪', "You're All Set", lang)}
            </h3>
            <p className="text-[13px] leading-relaxed text-[var(--rok-text-secondary)] max-w-md mx-auto">
              {bi(
                '按 Ctrl/⌘ + K 快速搜索与切换 Bot；点击右上角打开 Bot 详情、记忆、例行任务与云电脑。模型凭证统一在 Host 管理端（/admin/）配置。',
                'Press Ctrl/⌘ + K to jump between Bots anytime, and open Bot Detail for memory, routines, and Cloud Computer. Manage model keys in Host Admin (/admin/).',
                lang,
              )}
            </p>
            <button
              type="button"
              data-testid="onboarding-action-btn"
              onClick={() => {
                const desktop = (window as unknown as { rokbotDesktop?: { openHostAdmin?: () => Promise<unknown> | void } }).rokbotDesktop;
                if (desktop?.openHostAdmin) {
                  void desktop.openHostAdmin();
                } else {
                  window.open('/admin/', '_blank', 'noopener,noreferrer');
                }
              }}
              className="h-8 px-3.5 rounded-full border border-[var(--rok-border)] bg-[var(--rok-bg-card)] hover:bg-[var(--rok-bg-surface-2)] text-[12px] font-medium cursor-pointer transition"
            >
              {bi('打开 Host 管理端', 'Open Host Admin', lang)}
            </button>
          </div>
        )}

        {/* Footer controls */}
        <div className="flex items-center justify-between gap-2 pt-1">
          <button
            type="button"
            data-testid="onboarding-skip-btn"
            onClick={finishTour}
            className="h-9 px-3.5 rounded-full text-xs font-medium text-[var(--rok-text-muted)] hover:text-[var(--rok-text-primary)] cursor-pointer"
          >
            {bi('跳过', 'Skip', lang)}
          </button>

          <div className="flex items-center gap-2">
            {step > 0 && (
              <button
                type="button"
                data-testid="onboarding-prev-btn"
                onClick={() => setStep((s) => Math.max(0, s - 1))}
                className="h-9 px-4 rounded-full bg-[var(--rok-bg-surface-2)] text-xs font-semibold inline-flex items-center gap-1 cursor-pointer"
              >
                <ArrowLeft className="w-3.5 h-3.5" />
                <span>{bi('上一步', 'Back', lang)}</span>
              </button>
            )}
            {isLast ? (
              <button
                type="button"
                data-testid="onboarding-finish-btn"
                onClick={finishTour}
                className="h-9 px-5 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-xs font-semibold cursor-pointer"
              >
                {bi('开始使用', 'Get Started', lang)}
              </button>
            ) : (
              <button
                type="button"
                data-testid="onboarding-next-btn"
                onClick={() => setStep((s) => Math.min(totalSteps - 1, s + 1))}
                className="h-9 px-5 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-xs font-semibold inline-flex items-center gap-1 cursor-pointer"
              >
                <span>{bi('下一步', 'Next', lang)}</span>
                <ArrowRight className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>
      </div>
    </Modal>
  );
};
