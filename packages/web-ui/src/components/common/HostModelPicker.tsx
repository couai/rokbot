import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, LayoutGrid, Loader2, Search, Star, X } from 'lucide-react';
import type { ModelProvider, ModelSummaryProfile } from '@rokbot/protocol';
import { bi, type Lang } from '@/lib/i18n';
import {
  displayModelName,
  favoriteModelKey,
  formatShortContext,
  loadFavoriteModels,
  ModelBrandIcon,
  resolveModelBrandKey,
  resolveProfileBrandKey,
  toggleFavoriteModel,
} from './model-brand-icons';

export interface HostModelCatalogItem {
  id: string;
  displayName?: string;
  contextWindowTokens?: number;
  modality?: string;
  hidden?: boolean;
}

export interface HostModelPickerPanelProps {
  profiles: ModelSummaryProfile[];
  providers?: ModelProvider[];
  selectedProfileId: string;
  defaultProfileId?: string | null;
  allowInherit?: boolean;
  inheritLabel?: string;
  inheritDescription?: string;
  inheritOptionTestId?: string;
  searchTestId?: string;
  profileTestIdPrefix?: string;
  catalogModelsByProvider?: Record<string, HostModelCatalogItem[]>;
  allowedModalities?: readonly string[];
  lang: Lang;
  disabled?: boolean;
  onSelectProfile: (profileId: string, profile: ModelSummaryProfile | null) => void;
  onEnableModel?: (
    providerId: string,
    modelId: string,
    displayName: string,
    contextWindowTokens?: number,
  ) => void | Promise<void>;
  onSelectCustomModelId?: (modelId: string) => void;
  canAddCustom?: boolean;
  isMobileLayout?: boolean;
  autoFocusSearch?: boolean;
  listboxLabel?: string;
  emptyConfiguredNode?: React.ReactNode;
  footer?: React.ReactNode;
  className?: string;
}

interface NormalizedProviderGroup {
  id: string;
  name: string;
  baseUrl: string;
  authType: string;
  oauthProviderId?: string;
  profiles: ModelSummaryProfile[];
  catalogModels: HostModelCatalogItem[];
}

export function useIsNarrowViewport(breakpoint = 600): boolean {
  const [narrow, setNarrow] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth < breakpoint : false,
  );
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onResize = () => setNarrow(window.innerWidth < breakpoint);
    window.addEventListener('resize', onResize);
    onResize();
    return () => window.removeEventListener('resize', onResize);
  }, [breakpoint]);
  return narrow;
}

function buildProviderGroups(
  profiles: ModelSummaryProfile[],
  providers?: ModelProvider[],
  catalogModelsByProvider?: Record<string, HostModelCatalogItem[]>,
  allowedModalities?: readonly string[],
): NormalizedProviderGroup[] {
  const allowedSet = new Set(allowedModalities && allowedModalities.length > 0 ? allowedModalities : ['chat']);
  const matchModality = (m: HostModelCatalogItem) =>
    !m.hidden && ((!m.modality && allowedSet.has('chat')) || Boolean(m.modality && allowedSet.has(m.modality)));
  const map = new Map<string, NormalizedProviderGroup>();
  if (providers && providers.length > 0) {
    for (const p of providers) {
      map.set(p.id, {
        id: p.id,
        name: p.name || p.id,
        baseUrl: p.baseUrl ?? '',
        authType: p.authType ?? 'api-key',
        oauthProviderId: (p as { oauthProviderId?: string }).oauthProviderId,
        profiles: [],
        catalogModels: (catalogModelsByProvider?.[p.id] ?? []).filter(matchModality),
      });
    }
  }
  for (const prof of profiles) {
    const pid = prof.providerId || 'default';
    const existing = map.get(pid);
    if (existing) {
      existing.profiles.push(prof);
    } else {
      map.set(pid, {
        id: pid,
        name: prof.providerName || pid,
        baseUrl: '',
        authType: prof.authType ?? 'api-key',
        profiles: [prof],
        catalogModels: (catalogModelsByProvider?.[pid] ?? []).filter(matchModality),
      });
    }
  }
  return Array.from(map.values());
}

export const HostModelPickerPanel: React.FC<HostModelPickerPanelProps> = ({
  profiles,
  providers,
  selectedProfileId,
  defaultProfileId = null,
  allowInherit = false,
  inheritLabel,
  inheritDescription,
  inheritOptionTestId,
  searchTestId,
  profileTestIdPrefix,
  catalogModelsByProvider,
  allowedModalities,
  lang,
  disabled = false,
  onSelectProfile,
  onEnableModel,
  onSelectCustomModelId,
  canAddCustom = false,
  isMobileLayout = false,
  autoFocusSearch = false,
  listboxLabel,
  emptyConfiguredNode,
  footer,
  className = '',
}) => {
  const [search, setSearch] = useState('');
  const [activeScope, setActiveScope] = useState<'all' | 'fav' | string>('all');
  const [favorites, setFavorites] = useState<string[]>(() => loadFavoriteModels());
  const [enablingKey, setEnablingKey] = useState<string | null>(null);
  const composingRef = useRef(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!autoFocusSearch) return;
    const raf = requestAnimationFrame(() => inputRef.current?.focus());
    return () => cancelAnimationFrame(raf);
  }, [autoFocusSearch]);

  const favSet = useMemo(() => new Set(favorites), [favorites]);
  const allGroups = useMemo(
    () => buildProviderGroups(profiles, providers, catalogModelsByProvider, allowedModalities),
    [profiles, providers, catalogModelsByProvider, allowedModalities],
  );
  const railProviders = useMemo(
    () => allGroups.filter((g) => g.profiles.length > 0 || g.catalogModels.length > 0 || (providers && providers.length > 0)),
    [allGroups, providers],
  );

  const defaultProfile = useMemo(
    () => (defaultProfileId ? profiles.find((p) => p.id === defaultProfileId) ?? null : null),
    [profiles, defaultProfileId],
  );

  const q = search.trim().toLowerCase();
  const rawQuery = search.trim();
  const allowCustomEntry = Boolean(canAddCustom || onEnableModel || onSelectCustomModelId);

  const { visibleGroups, exactMatch, totalMatches } = useMemo(() => {
    let matches = 0;
    let exact = false;
    const groups: Array<{
      group: NormalizedProviderGroup;
      brandKey: string;
      profiles: ModelSummaryProfile[];
      catalogItems: HostModelCatalogItem[];
    }> = [];

    for (const group of allGroups) {
      if (activeScope !== 'all' && activeScope !== 'fav' && activeScope !== group.id) {
        continue;
      }
      const brandKey = resolveModelBrandKey(group.name, group.baseUrl, group.oauthProviderId ?? '');
      const profByModel = new Set<string>();
      const matchedProfiles: ModelSummaryProfile[] = [];
      for (const prof of group.profiles) {
        profByModel.add(prof.model);
        const fk = favoriteModelKey(group.id, prof.model);
        const isFav = favSet.has(fk);
        if (activeScope === 'fav' && !isFav) continue;
        const disp = displayModelName(prof.name, prof.model, group.name);
        if (q) {
          const hay = `${disp} ${prof.model} ${group.name} ${group.id} ${prof.accountLabel ?? ''}`.toLowerCase();
          if (!hay.includes(q)) continue;
        }
        if (q && prof.model.toLowerCase() === q) exact = true;
        matchedProfiles.push(prof);
        matches += 1;
      }

      const matchedCatalog: HostModelCatalogItem[] = [];
      let extraShown = 0;
      if (onEnableModel && group.catalogModels.length > 0) {
        for (const m of group.catalogModels) {
          if (profByModel.has(m.id)) continue;
          if (!q && extraShown >= 24) break;
          const fk = favoriteModelKey(group.id, m.id);
          const isFav = favSet.has(fk);
          if (activeScope === 'fav' && !isFav) continue;
          const disp = m.displayName || m.id;
          if (q) {
            const hay = `${disp} ${m.id} ${group.name}`.toLowerCase();
            if (!hay.includes(q)) continue;
          }
          if (q && m.id.toLowerCase() === q) exact = true;
          matchedCatalog.push(m);
          extraShown += 1;
          matches += 1;
        }
      }

      if (matchedProfiles.length > 0 || matchedCatalog.length > 0) {
        groups.push({ group, brandKey, profiles: matchedProfiles, catalogItems: matchedCatalog });
      }
    }

    return { visibleGroups: groups, exactMatch: exact, totalMatches: matches };
  }, [allGroups, activeScope, favSet, q, onEnableModel]);

  const targetCustomProvider = useMemo(() => {
    if (!onEnableModel || allGroups.length === 0) return null;
    if (activeScope !== 'all' && activeScope !== 'fav') {
      return allGroups.find((g) => g.id === activeScope) ?? null;
    }
    return allGroups.find((g) => g.baseUrl !== 'demo://local') ?? allGroups[0] ?? null;
  }, [allGroups, activeScope, onEnableModel]);

  const showCustomRow =
    Boolean(rawQuery) &&
    !exactMatch &&
    (Boolean(onSelectCustomModelId) || Boolean(onEnableModel && targetCustomProvider));

  const handleToggleFav = (e: React.MouseEvent, favKey: string) => {
    e.stopPropagation();
    e.preventDefault();
    setFavorites(toggleFavoriteModel(favKey));
  };

  const handleEnable = async (
    providerId: string,
    modelId: string,
    displayName: string,
    contextWindowTokens?: number,
  ) => {
    if (!onEnableModel || enablingKey) return;
    const key = `${providerId}::${modelId}`;
    setEnablingKey(key);
    try {
      await onEnableModel(providerId, modelId, displayName, contextWindowTokens);
    } finally {
      setEnablingKey(null);
    }
  };

  const searchPlaceholder = allowCustomEntry
    ? bi('筛选，或输入任意模型 ID...', 'Filter, or enter any model ID...', lang)
    : bi('筛选模型或服务商...', 'Filter models or providers...', lang);

  const railScopeBtnClass = (active: boolean) =>
    `shrink-0 flex items-center justify-center rounded-[9px] border-0 transition cursor-pointer ${
      isMobileLayout ? 'h-8 px-2.5 gap-1.5 text-[12px] font-medium' : 'w-[34px] h-[34px]'
    } ${
      active
        ? 'bg-[#4F46E5]/12 text-[#4F46E5] dark:bg-[#818CF8]/22 dark:text-[#A5B4FC]'
        : 'bg-transparent text-[var(--rok-text-secondary)] hover:bg-[var(--rok-bg-surface-2)] hover:text-[var(--rok-text-primary)]'
    }`;

  const renderRailContent = () => (
    <>
      <button
        type="button"
        data-testid="host-model-scope-all"
        title={bi('全部服务商', 'All providers', lang)}
        aria-label={bi('全部服务商', 'All providers', lang)}
        aria-pressed={activeScope === 'all'}
        onClick={() => setActiveScope('all')}
        className={railScopeBtnClass(activeScope === 'all')}
      >
        <LayoutGrid className="w-4 h-4 shrink-0" />
        {isMobileLayout && <span>{bi('全部', 'All', lang)}</span>}
      </button>
      <button
        type="button"
        data-testid="host-model-scope-fav"
        title={bi('收藏', 'Favorites', lang)}
        aria-label={bi('收藏', 'Favorites', lang)}
        aria-pressed={activeScope === 'fav'}
        onClick={() => setActiveScope('fav')}
        className={railScopeBtnClass(activeScope === 'fav')}
      >
        <Star className={`w-4 h-4 shrink-0 ${activeScope === 'fav' ? 'fill-current' : ''}`} />
        {isMobileLayout && <span>{bi('收藏', 'Favorites', lang)}</span>}
      </button>
      {railProviders.length > 0 && (
        <div
          className={
            isMobileLayout
              ? 'w-px h-5 bg-[var(--rok-border-subtle)] mx-0.5 shrink-0'
              : 'w-5 h-px bg-[var(--rok-border-subtle)] my-[3px] shrink-0'
          }
        />
      )}
      {railProviders.map((prov) => {
        const bKey = resolveModelBrandKey(prov.name, prov.baseUrl, prov.oauthProviderId ?? '');
        const active = activeScope === prov.id;
        return (
          <button
            key={prov.id}
            type="button"
            data-testid={`host-model-scope-${prov.id}`}
            title={prov.name}
            aria-label={prov.name}
            aria-pressed={active}
            onClick={() => setActiveScope(prov.id)}
            className={railScopeBtnClass(active)}
          >
            <ModelBrandIcon brandKey={bKey} fallbackLabel={prov.name} size={17} />
            {isMobileLayout && (
              <span className="max-w-[96px] truncate">{prov.name}</span>
            )}
          </button>
        );
      })}
    </>
  );

  const showInheritRow = allowInherit && !q && activeScope === 'all';
  const resolvedInheritTitle = inheritLabel || bi('沿用默认路由', 'Follow default route', lang);
  const resolvedInheritDesc =
    inheritDescription ||
    (defaultProfile
      ? `${displayModelName(defaultProfile.name, defaultProfile.model, defaultProfile.providerName)} · ${defaultProfile.model}`
      : bi('自动继承当前主模型', 'Inherit primary model', lang));

  const rowBaseClass = (selected: boolean) =>
    `w-full flex items-center gap-2 rounded-[9px] text-left transition cursor-pointer disabled:opacity-50 ${
      isMobileLayout ? 'min-h-[44px] px-2.5 py-2' : 'min-h-[36px] px-[9px] py-[5px]'
    } ${
      selected
        ? 'bg-[#4F46E5]/10 dark:bg-[#818CF8]/18'
        : 'hover:bg-[#4F46E5]/8 dark:hover:bg-[#818CF8]/14'
    }`;

  return (
    <div className={`flex flex-col min-h-0 overflow-hidden bg-[var(--rok-bg-card)] ${className}`}>
      {/* Top Search Bar */}
      <div className="flex items-center gap-2 h-10 px-3 border-b border-[var(--rok-border-subtle)] shrink-0">
        <Search className="w-[15px] h-[15px] text-[var(--rok-text-muted)] shrink-0 pointer-events-none" />
        <input
          ref={inputRef}
          type="text"
          data-testid={searchTestId}
          value={search}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={(e) => {
            composingRef.current = false;
            setSearch(e.currentTarget.value);
          }}
          onChange={(e) => {
            setSearch(e.target.value);
          }}
          placeholder={searchPlaceholder}
          autoComplete="off"
          className="flex-1 min-w-0 bg-transparent border-0 outline-none text-[13px] text-[var(--rok-text-primary)] placeholder:text-[var(--rok-text-muted)]"
        />
        {search && (
          <button
            type="button"
            aria-label={bi('清空搜索', 'Clear search', lang)}
            onClick={() => setSearch('')}
            className="w-5 h-5 rounded-full flex items-center justify-center text-[var(--rok-text-muted)] hover:bg-[var(--rok-bg-surface-2)] hover:text-[var(--rok-text-primary)] cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        )}
      </div>

      {/* Mobile: Horizontal Scrollable Provider Strip */}
      {isMobileLayout && railProviders.length > 0 && (
        <div
          className="flex items-center gap-1 px-2.5 py-2 border-b border-[var(--rok-border-subtle)] overflow-x-auto rok-no-scrollbar shrink-0"
          role="tablist"
          aria-label={bi('按服务商筛选', 'Filter by provider', lang)}
        >
          {renderRailContent()}
        </div>
      )}

      {/* Body: Desktop Left Vertical Rail + Scrollable Grouped List */}
      <div className="flex flex-1 min-h-0 overflow-hidden">
        {!isMobileLayout && (
          <div
            className="w-[46px] shrink-0 border-r border-[var(--rok-border-subtle)] px-[5px] py-[6px] flex flex-col items-center gap-1 overflow-y-auto rok-no-scrollbar"
            role="tablist"
            aria-orientation="vertical"
            aria-label={bi('按服务商筛选', 'Filter by provider', lang)}
          >
            {renderRailContent()}
          </div>
        )}

        <div
          role="listbox"
          aria-label={listboxLabel || bi('选择模型', 'Select model', lang)}
          className="flex-1 min-w-0 overflow-y-auto px-2 py-1.5 space-y-0.5"
        >
          {/* Inherit Default Route row */}
          {showInheritRow && (
            <button
              type="button"
              role="option"
              aria-selected={!selectedProfileId}
              data-testid={inheritOptionTestId}
              disabled={disabled}
              onClick={() => onSelectProfile('', null)}
              className={rowBaseClass(!selectedProfileId)}
            >
              <span className="text-[13px] font-medium text-[var(--rok-text-secondary)] whitespace-nowrap shrink-0">
                {resolvedInheritTitle}
              </span>
              <span className="text-[11.5px] font-mono text-[var(--rok-text-muted)] truncate flex-1 min-w-0">
                {resolvedInheritDesc}
              </span>
              {!selectedProfileId && (
                <Check className="w-3.5 h-3.5 text-[#4F46E5] dark:text-[#A5B4FC] shrink-0" />
              )}
            </button>
          )}

          {/* Grouped Provider Sections */}
          {visibleGroups.map(({ group, brandKey, profiles: gProfiles, catalogItems }) => (
            <div key={group.id} className="space-y-0.5">
              <div className="px-2 pt-1.5 pb-1 flex items-center gap-1.5 text-[11px] font-semibold text-[var(--rok-text-muted)]">
                <ModelBrandIcon brandKey={brandKey} fallbackLabel={group.name} size={13} />
                <span className="truncate">{group.name}</span>
              </div>

              {gProfiles.map((prof) => {
                const isSelected = selectedProfileId === prof.id;
                const isDefaultProf = Boolean(defaultProfileId && prof.id === defaultProfileId);
                const isOAuthIssue =
                  prof.authType === 'oauth' &&
                  (prof.oauthStatus === 'expired' || prof.oauthStatus === 'error');
                const disp = displayModelName(prof.name, prof.model, group.name);
                const ctxTxt = formatShortContext(prof.contextWindowTokens);
                const badgeTxt = isDefaultProf
                  ? bi('默认', 'Default', lang)
                  : prof.authType === 'oauth'
                    ? prof.accountLabel
                      ? `OAuth · ${prof.accountLabel}`
                      : 'OAuth'
                    : ctxTxt;
                const itemBrand = resolveProfileBrandKey(prof, {
                  name: group.name,
                  baseUrl: group.baseUrl,
                  oauthProviderId: group.oauthProviderId,
                });
                const fk = favoriteModelKey(group.id, prof.model);
                const isFav = favSet.has(fk);

                return (
                  <div
                    key={prof.id}
                    className={`group flex items-center gap-1 rounded-[9px] transition ${
                      isSelected
                        ? 'bg-[#4F46E5]/10 dark:bg-[#818CF8]/18'
                        : 'hover:bg-[#4F46E5]/8 dark:hover:bg-[#818CF8]/14'
                    }`}
                  >
                    <button
                      type="button"
                      role="option"
                      aria-selected={isSelected}
                      data-testid={profileTestIdPrefix ? `${profileTestIdPrefix}${prof.id}` : undefined}
                      disabled={disabled}
                      onClick={() => onSelectProfile(prof.id, prof)}
                      className={`flex-1 min-w-0 flex items-center gap-2 text-left bg-transparent border-0 cursor-pointer disabled:opacity-50 ${
                        isMobileLayout ? 'min-h-[44px] pl-2.5 pr-1 py-2' : 'min-h-[36px] pl-[9px] pr-1 py-[5px]'
                      }`}
                    >
                      <ModelBrandIcon brandKey={itemBrand} fallbackLabel={disp} size={16} />
                      <span className="text-[13px] font-medium text-[var(--rok-text-primary)] whitespace-nowrap truncate max-w-[42%]">
                        {disp}
                      </span>
                      {badgeTxt && (
                        <span
                          className={`text-[10.5px] px-1.5 py-[1px] rounded-[6px] font-medium whitespace-nowrap shrink-0 max-w-[110px] truncate ${
                            isOAuthIssue
                              ? 'bg-[var(--rok-danger)]/14 text-[var(--rok-danger)]'
                              : 'bg-[#4F46E5]/10 text-[#4F46E5] dark:bg-[#818CF8]/22 dark:text-[#C7D2FE]'
                          }`}
                        >
                          {badgeTxt}
                        </span>
                      )}
                      {isOAuthIssue && (
                        <span
                          data-testid={profileTestIdPrefix ? `${profileTestIdPrefix}expired-${prof.id}` : undefined}
                          className="text-[10px] px-1.5 py-[1px] rounded-[6px] font-semibold bg-[var(--rok-warning)]/18 text-[var(--rok-warning)] whitespace-nowrap shrink-0"
                        >
                          {prof.oauthStatus === 'error'
                            ? bi('异常', 'Error', lang)
                            : bi('已过期', 'Expired', lang)}
                        </span>
                      )}
                      <span className="text-[11.5px] font-mono text-[var(--rok-text-muted)] truncate flex-1 min-w-0">
                        {prof.model}
                      </span>
                    </button>
                    <button
                      type="button"
                      data-testid={`host-model-fav-${group.id}::${prof.model}`}
                      aria-label={isFav ? bi('取消收藏', 'Unfavorite', lang) : bi('收藏', 'Favorite', lang)}
                      aria-pressed={isFav}
                      onClick={(e) => handleToggleFav(e, fk)}
                      className={`shrink-0 mr-1 rounded-[6px] inline-flex items-center justify-center border-0 bg-transparent cursor-pointer transition ${
                        isMobileLayout ? 'w-8 h-8' : 'w-6 h-6'
                      } ${
                        isFav
                          ? 'text-[#F59E0B] opacity-100'
                          : 'text-[var(--rok-text-muted)] opacity-45 hover:opacity-100 group-hover:opacity-80'
                      }`}
                    >
                      <Star className={`w-3.5 h-3.5 ${isFav ? 'fill-current' : ''}`} />
                    </button>
                  </div>
                );
              })}

              {/* Discovered / Un-enabled Catalog Chat Models */}
              {catalogItems.map((m) => {
                const disp = m.displayName || m.id;
                const fk = favoriteModelKey(group.id, m.id);
                const isFav = favSet.has(fk);
                const itemBrand = resolveProfileBrandKey(
                  { model: m.id, name: disp },
                  { name: group.name, baseUrl: group.baseUrl, oauthProviderId: group.oauthProviderId },
                );
                const busyThis = enablingKey === fk;
                return (
                  <div
                    key={`cat-${group.id}-${m.id}`}
                    className="group flex items-center gap-1 rounded-[9px] hover:bg-[#4F46E5]/8 dark:hover:bg-[#818CF8]/14 transition"
                  >
                    <button
                      type="button"
                      data-testid={`host-model-enable-${m.id}`}
                      disabled={disabled || Boolean(enablingKey)}
                      onClick={() => void handleEnable(group.id, m.id, disp, m.contextWindowTokens)}
                      className={`flex-1 min-w-0 flex items-center gap-2 text-left bg-transparent border-0 cursor-pointer disabled:opacity-50 ${
                        isMobileLayout ? 'min-h-[44px] pl-2.5 pr-1 py-2' : 'min-h-[36px] pl-[9px] pr-1 py-[5px]'
                      }`}
                    >
                      <ModelBrandIcon brandKey={itemBrand} fallbackLabel={disp} size={16} />
                      <span className="text-[13px] font-medium text-[var(--rok-text-primary)] whitespace-nowrap truncate max-w-[46%]">
                        {disp}
                      </span>
                      <span className="text-[10.5px] px-1.5 py-[1px] rounded-[6px] font-medium whitespace-nowrap shrink-0 bg-[#4F46E5]/10 text-[#4F46E5] dark:bg-[#818CF8]/22 dark:text-[#C7D2FE] inline-flex items-center gap-1">
                        {busyThis && <Loader2 className="w-2.5 h-2.5 animate-spin" />}
                        <span>+ {bi('启用', 'Add', lang)}</span>
                      </span>
                      {m.modality === 'decision' && (
                        <span className="text-[9.5px] px-1.5 py-[1px] rounded-[6px] font-semibold whitespace-nowrap shrink-0 bg-[#0EA5E9]/12 text-[#0284C7] dark:bg-[#38BDF8]/20 dark:text-[#7DD3FC]">
                          DECISION
                        </span>
                      )}
                      <span className="text-[11.5px] font-mono text-[var(--rok-text-muted)] truncate flex-1 min-w-0">
                        {m.id}
                      </span>
                    </button>
                    <button
                      type="button"
                      aria-label={isFav ? bi('取消收藏', 'Unfavorite', lang) : bi('收藏', 'Favorite', lang)}
                      aria-pressed={isFav}
                      onClick={(e) => handleToggleFav(e, fk)}
                      className={`shrink-0 mr-1 rounded-[6px] inline-flex items-center justify-center border-0 bg-transparent cursor-pointer transition ${
                        isMobileLayout ? 'w-8 h-8' : 'w-6 h-6'
                      } ${
                        isFav
                          ? 'text-[#F59E0B] opacity-100'
                          : 'text-[var(--rok-text-muted)] opacity-45 hover:opacity-100 group-hover:opacity-80'
                      }`}
                    >
                      <Star className={`w-3.5 h-3.5 ${isFav ? 'fill-current' : ''}`} />
                    </button>
                  </div>
                );
              })}
            </div>
          ))}

          {/* Custom Model ID Entry */}
          {showCustomRow && (
            <div className="space-y-0.5 pt-1">
              <div className="px-2 pt-1 pb-0.5 text-[11px] font-semibold text-[var(--rok-text-muted)]">
                {bi('自定义模型 ID', 'Custom model ID', lang)}
              </div>
              <button
                type="button"
                data-testid="host-model-custom-add"
                disabled={disabled || Boolean(enablingKey)}
                onClick={() => {
                  if (onSelectCustomModelId) {
                    onSelectCustomModelId(rawQuery);
                  } else if (onEnableModel && targetCustomProvider) {
                    void handleEnable(targetCustomProvider.id, rawQuery, rawQuery, 128000);
                  }
                }}
                className={rowBaseClass(false)}
              >
                <span className="text-[10.5px] px-1.5 py-[1px] rounded-[6px] font-medium whitespace-nowrap shrink-0 bg-[#4F46E5]/10 text-[#4F46E5] dark:bg-[#818CF8]/22 dark:text-[#C7D2FE]">
                  + {bi('添加', 'Use', lang)}
                </span>
                <span className="text-[13px] font-medium text-[var(--rok-text-primary)] truncate">
                  {bi(`使用自定义模型 ID: "${rawQuery}"`, `Use custom model ID: "${rawQuery}"`, lang)}
                </span>
                {targetCustomProvider && !onSelectCustomModelId && (
                  <span className="text-[11.5px] font-mono text-[var(--rok-text-muted)] truncate">
                    {targetCustomProvider.name}
                  </span>
                )}
              </button>
            </div>
          )}

          {/* Empty State */}
          {!showInheritRow && totalMatches === 0 && !showCustomRow && (
            <div className="px-3 py-6 text-center text-[12.5px] text-[var(--rok-text-muted)]">
              {profiles.length === 0 && emptyConfiguredNode
                ? emptyConfiguredNode
                : activeScope === 'fav'
                  ? bi('暂无收藏模型，点击右侧星标收藏', 'No favorite models yet', lang)
                  : bi('无匹配模型', 'No matching models', lang)}
            </div>
          )}
        </div>
      </div>

      {footer && (
        <div className="shrink-0 border-t border-[var(--rok-border-subtle)]">
          {footer}
        </div>
      )}
    </div>
  );
};

export interface HostModelPickerProps {
  profiles: ModelSummaryProfile[];
  providers?: ModelProvider[];
  value: string;
  defaultProfileId?: string | null;
  allowInherit?: boolean;
  emptyLabel?: string;
  inheritLabel?: string;
  inheritDescription?: string;
  title?: string;
  testId?: string;
  searchTestId?: string;
  inheritOptionTestId?: string;
  profileTestIdPrefix?: string;
  ariaLabel?: string;
  disabled?: boolean;
  size?: 'sm' | 'pill' | 'md';
  className?: string;
  catalogModelsByProvider?: Record<string, HostModelCatalogItem[]>;
  allowedModalities?: readonly string[];
  lang: Lang;
  canAddCustom?: boolean;
  onChange: (profileId: string, profile: ModelSummaryProfile | null) => void;
  onEnableModel?: (
    providerId: string,
    modelId: string,
    displayName: string,
    contextWindowTokens?: number,
  ) => void | Promise<void>;
  onSelectCustomModelId?: (modelId: string) => void;
  footer?: React.ReactNode;
  onOpenChange?: (open: boolean) => void;
}

export const HostModelPicker: React.FC<HostModelPickerProps> = ({
  profiles,
  providers,
  value,
  defaultProfileId = null,
  allowInherit = false,
  emptyLabel,
  inheritLabel,
  inheritDescription,
  title,
  testId,
  searchTestId,
  inheritOptionTestId,
  profileTestIdPrefix,
  ariaLabel,
  disabled = false,
  size = 'sm',
  className = '',
  catalogModelsByProvider,
  allowedModalities,
  lang,
  canAddCustom = false,
  onChange,
  onEnableModel,
  onSelectCustomModelId,
  footer,
  onOpenChange,
}) => {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ left: number; top: number; width: number; maxHeight: number } | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const isMobile = useIsNarrowViewport(600);

  const selectedProfile = useMemo(
    () => (value ? profiles.find((p) => p.id === value) ?? null : null),
    [profiles, value],
  );
  const selectedProvider = useMemo(
    () =>
      selectedProfile && providers
        ? providers.find((p) => p.id === selectedProfile.providerId) ?? null
        : null,
    [providers, selectedProfile],
  );

  const updateOpen = (next: boolean) => {
    setOpen(next);
    onOpenChange?.(next);
  };

  useLayoutEffect(() => {
    if (!open || isMobile) return;
    const recompute = () => {
      const el = triggerRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const vw = window.innerWidth || 1024;
      const vh = window.innerHeight || 768;
      const popW = Math.min(510, Math.max(280, vw - 16));
      const popH = Math.min(430, Math.max(220, vh - 24));
      const left = Math.max(8, Math.min(rect.left, vw - popW - 8));
      let top = rect.bottom + 6;
      if (top + popH > vh - 8 && rect.top - popH - 6 >= 8) {
        top = rect.top - popH - 6;
      } else if (top + popH > vh - 8) {
        top = Math.max(8, vh - popH - 8);
      }
      setPos({ left: Math.round(left), top: Math.round(top), width: Math.round(popW), maxHeight: Math.round(popH) });
    };
    recompute();
    window.addEventListener('resize', recompute);
    window.addEventListener('scroll', recompute, true);
    return () => {
      window.removeEventListener('resize', recompute);
      window.removeEventListener('scroll', recompute, true);
    };
  }, [open, isMobile]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (popoverRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
      updateOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        updateOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener('mousedown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open]);

  const sizeClass =
    size === 'pill'
      ? 'h-8 px-2.5 rounded-full text-[12px]'
      : size === 'md'
        ? 'h-9 px-3 rounded-[10px] text-[13px]'
        : 'h-8 px-2.5 rounded-[10px] text-[12.5px]';

  const triggerDisp = selectedProfile
    ? displayModelName(
        selectedProfile.name,
        selectedProfile.model,
        selectedProvider?.name ?? selectedProfile.providerName,
      )
    : value || '';

  const fallbackEmptyText =
    emptyLabel ||
    inheritLabel ||
    (allowInherit ? bi('沿用默认路由', 'Follow default route', lang) : bi('选择模型...', 'Select model...', lang));

  const panelContent = (
    <HostModelPickerPanel
      profiles={profiles}
      providers={providers}
      selectedProfileId={value}
      defaultProfileId={defaultProfileId}
      allowInherit={allowInherit}
      inheritLabel={inheritLabel}
      inheritDescription={inheritDescription}
      inheritOptionTestId={inheritOptionTestId}
      searchTestId={searchTestId}
      profileTestIdPrefix={profileTestIdPrefix}
      catalogModelsByProvider={catalogModelsByProvider}
      allowedModalities={allowedModalities}
      lang={lang}
      disabled={disabled}
      canAddCustom={canAddCustom}
      isMobileLayout={isMobile}
      autoFocusSearch={!isMobile}
      listboxLabel={ariaLabel || title}
      footer={footer}
      className="flex-1 min-h-0"
      onSelectProfile={(pid, prof) => {
        onChange(pid, prof);
        updateOpen(false);
      }}
      onEnableModel={
        onEnableModel
          ? async (pvId, mdId, disp, ctx) => {
              await onEnableModel(pvId, mdId, disp, ctx);
              updateOpen(false);
            }
          : undefined
      }
      onSelectCustomModelId={
        onSelectCustomModelId
          ? (mdId) => {
              onSelectCustomModelId(mdId);
              updateOpen(false);
            }
          : undefined
      }
    />
  );

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        data-testid={testId}
        aria-label={ariaLabel}
        aria-expanded={open}
        aria-haspopup="listbox"
        disabled={disabled}
        onClick={() => {
          if (!disabled) updateOpen(!open);
        }}
        className={`inline-flex items-center gap-1.5 border border-[var(--rok-border)] bg-[var(--rok-bg-card)] hover:bg-[var(--rok-bg-surface-2)]/70 text-[var(--rok-text-primary)] font-medium transition cursor-pointer disabled:opacity-55 disabled:cursor-not-allowed min-w-0 ${sizeClass} ${className}`}
      >
        {selectedProfile ? (
          <>
            <ModelBrandIcon
              brandKey={resolveProfileBrandKey(selectedProfile, selectedProvider ?? { name: selectedProfile.providerName })}
              fallbackLabel={triggerDisp}
              size={15}
            />
            <span className="truncate">{triggerDisp}</span>
            {selectedProfile.model && selectedProfile.model !== triggerDisp && size !== 'pill' && (
              <span className="text-[11px] font-mono text-[var(--rok-text-muted)] truncate hidden sm:inline max-w-[140px]">
                {selectedProfile.model}
              </span>
            )}
          </>
        ) : triggerDisp ? (
          <span className="truncate font-mono text-[12px]">{triggerDisp}</span>
        ) : (
          <span className="truncate text-[var(--rok-text-muted)] font-normal">{fallbackEmptyText}</span>
        )}
        <ChevronDown
          className={`w-3.5 h-3.5 text-[var(--rok-text-muted)] shrink-0 ml-auto transition-transform duration-150 ${
            open ? 'rotate-180' : ''
          }`}
        />
      </button>

      {open &&
        typeof document !== 'undefined' &&
        createPortal(
          isMobile ? (
            <div className="fixed inset-0 z-[160] flex items-end bg-black/45 backdrop-blur-[1px]">
              <button
                type="button"
                aria-label={bi('关闭', 'Close', lang)}
                className="absolute inset-0 w-full h-full cursor-default"
                onClick={() => updateOpen(false)}
              />
              <div
                ref={popoverRef}
                role="dialog"
                aria-modal="true"
                aria-label={title || ariaLabel || bi('选择模型', 'Select model', lang)}
                className="relative w-full max-h-[82vh] flex flex-col rounded-t-[20px] bg-[var(--rok-bg-card)] border-t border-[var(--rok-border)] shadow-2xl overflow-hidden pb-[env(safe-area-inset-bottom)]"
              >
                <div className="flex justify-center pt-2 pb-1 shrink-0">
                  <div className="w-9 h-1 rounded-full bg-[var(--rok-border)]" />
                </div>
                <div className="flex items-center justify-between px-4 pb-2 shrink-0">
                  <span className="text-[15px] font-semibold text-[var(--rok-text-primary)] truncate">
                    {title || ariaLabel || bi('选择模型', 'Select model', lang)}
                  </span>
                  <button
                    type="button"
                    aria-label={bi('关闭', 'Close', lang)}
                    onClick={() => updateOpen(false)}
                    className="w-7 h-7 rounded-full flex items-center justify-center text-[var(--rok-text-muted)] hover:bg-[var(--rok-bg-surface-2)] cursor-pointer"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>
                {panelContent}
              </div>
            </div>
          ) : (
            <div
              ref={popoverRef}
              style={{
                position: 'fixed',
                left: pos?.left ?? 8,
                top: pos?.top ?? 8,
                width: pos?.width ?? 510,
                maxHeight: pos?.maxHeight ?? 430,
                zIndex: 160,
              }}
              className="flex flex-col rounded-[14px] bg-[var(--rok-bg-card)] border border-[var(--rok-border)] shadow-[0_18px_48px_rgba(15,23,42,0.18)] dark:shadow-[0_20px_56px_rgba(0,0,0,0.48)] overflow-hidden"
            >
              {panelContent}
            </div>
          ),
          document.body,
        )}
    </>
  );
};
