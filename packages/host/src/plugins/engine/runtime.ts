import {
  normalizePluginDeepLinkPrefix,
  type I18nText,
  type InstalledPluginRecord,
  type PluginRuntimeDeepLink,
  type PluginRuntimePayload,
  type PluginRuntimeSlotItem,
  type PluginSlotDef,
  type PluginSlotName,
} from '../types.js';

export function collectPluginDeepLinks(plugin: InstalledPluginRecord): PluginRuntimeDeepLink[] {
  const out: PluginRuntimeDeepLink[] = [];
  const seen = new Set<string>();
  const tabs = plugin.manifest?.ui?.workbenchTabs ?? [];
  const firstIframeTab = tabs.find((t) => t.renderMode === 'iframe' || t.entryUrl);

  const addRule = (
    rawPrefix: string | undefined,
    opts: {
      openMode?: 'workbench' | 'panel';
      workbenchTabId?: string;
      title?: I18nText;
      icon?: string;
    } = {},
  ) => {
    if (!rawPrefix) return;
    const prefix = normalizePluginDeepLinkPrefix(rawPrefix, plugin.id);
    if (!prefix || seen.has(prefix)) return;
    seen.add(prefix);
    const matchedTab = opts.workbenchTabId
      ? tabs.find((t) => t.id === opts.workbenchTabId)
      : tabs.find((t) => {
          const tabPrefix = t.entryUrl ? normalizePluginDeepLinkPrefix(t.entryUrl, plugin.id) : null;
          return tabPrefix === prefix;
        });
    const resolvedTabId = opts.workbenchTabId ?? matchedTab?.id;
    const openMode: 'workbench' | 'panel' =
      opts.openMode ?? (resolvedTabId ? 'workbench' : 'panel');
    out.push({
      pluginId: plugin.id,
      pluginName: plugin.nameI18n,
      pathPrefix: prefix,
      openMode,
      ...(resolvedTabId ? { workbenchTabId: resolvedTabId } : {}),
      title: opts.title ?? matchedTab?.title ?? plugin.nameI18n,
      icon: opts.icon ?? matchedTab?.icon ?? plugin.icon,
    });
  };

  const declared = plugin.manifest?.deepLinks ?? plugin.manifest?.ui?.deepLinks;
  if (declared && declared.length > 0) {
    for (const def of declared) {
      addRule(def.pathPrefix, {
        openMode: def.openMode,
        workbenchTabId: def.workbenchTabId,
        title: def.title,
        icon: def.icon,
      });
    }
    return out;
  }

  // Backwards-compatible auto-derivation for manifests without an explicit `deepLinks` field
  for (const tab of tabs) {
    if (tab.entryUrl) {
      addRule(tab.entryUrl, {
        openMode: 'workbench',
        workbenchTabId: tab.id,
        title: tab.title,
        icon: tab.icon,
      });
    }
  }
  if (plugin.manifest?.proxy?.mount) {
    addRule(plugin.manifest.proxy.mount, {
      openMode: firstIframeTab ? 'workbench' : 'panel',
      workbenchTabId: firstIframeTab?.id,
      title: firstIframeTab?.title ?? plugin.nameI18n,
      icon: firstIframeTab?.icon ?? plugin.icon,
    });
  }
  if (plugin.hasUi) {
    addRule(`/plugin-ui/${plugin.id}`, {
      openMode: 'panel',
      title: plugin.nameI18n,
      icon: plugin.icon,
    });
  }
  return out;
}

export function buildRuntime(
  enabledPlugins: InstalledPluginRecord[],
  hydrateSlotDefs: (plugin: InstalledPluginRecord) => PluginSlotDef[],
  collectDeepLinks: (plugin: InstalledPluginRecord) => PluginRuntimeDeepLink[],
): PluginRuntimePayload {
  const themeTokens: Record<string, string> = {};
  const slots: Record<PluginSlotName, PluginRuntimeSlotItem[]> = {
    'home.banner': [],
    'chat.banner': [],
    'chat.header.actions': [],
    'chat.composer.actions': [],
    'chat.message.actions': [],
    'botDetail.sections': [],
    'settings.panel': [],
    'message.card': [],
    'workspace.workbench': [],
    'computer.node.card': [],
  };
  const workbenchTabs: PluginRuntimePayload['workbenchTabs'] = [];
  const deepLinks: PluginRuntimeDeepLink[] = [];
  const slashCommands: PluginRuntimePayload['slashCommands'] = [];
  const tools: PluginRuntimePayload['tools'] = [];

  for (const plugin of enabledPlugins) {
    if (plugin.manifest?.ui?.themeTokens) {
      Object.assign(themeTokens, plugin.manifest.ui.themeTokens);
    }

    for (const tab of plugin.manifest?.ui?.workbenchTabs ?? []) {
      workbenchTabs.push({
        ...tab,
        ...(tab.entryUrl ? { uiPath: tab.entryUrl } : {}),
        pluginId: plugin.id,
        pluginName: plugin.nameI18n,
      });
    }

    for (const dl of collectDeepLinks(plugin)) {
      deepLinks.push(dl);
    }

    const hydratedSlots = hydrateSlotDefs(plugin);
    for (const s of hydratedSlots) {
      slots[s.slot].push({
        pluginId: plugin.id,
        pluginName: plugin.nameI18n,
        slotDefId: s.id,
        slot: s.slot,
        title: s.title,
        kind: s.kind,
        ...(s.icon ? { icon: s.icon } : {}),
        ...(s.badgeText ? { badgeText: s.badgeText } : {}),
        ...(s.widget ? { widget: s.widget } : {}),
        ...(s.actionId ? { actionId: s.actionId } : {}),
      });
    }

    for (const cmd of plugin.manifest?.slashCommands ?? []) {
      slashCommands.push({
        ...cmd,
        pluginId: plugin.id,
        pluginName: plugin.nameI18n,
      });
    }

    for (const tool of plugin.manifest?.tools ?? []) {
      tools.push({
        ...tool,
        pluginId: plugin.id,
      });
    }
  }

  workbenchTabs.sort((a, b) => (a.order ?? 100) - (b.order ?? 100));

  const mountedPlugins = enabledPlugins.map((p) => ({
    id: p.id,
    mountPrefix: p.id === 'coding-workbench' || p.id === 'agy-remote' ? `/plugins/${p.id}` : `/plugin-ui/${encodeURIComponent(p.id)}`,
    hasUi: Boolean(p.hasUi),
    capabilities: {
      workbenchTabs: (p.manifest?.ui?.workbenchTabs?.length ?? 0) > 0,
      deepLinks: collectDeepLinks(p).length > 0,
      tools: (p.manifest?.tools?.length ?? 0) > 0,
      slashCommands: (p.manifest?.slashCommands?.length ?? 0) > 0,
    },
  }));

  return {
    ok: true,
    themeTokens,
    slots,
    workbenchTabs,
    deepLinks,
    slashCommands,
    tools,
    plugins: enabledPlugins,
    mountedPlugins,
  } as PluginRuntimePayload;
}
