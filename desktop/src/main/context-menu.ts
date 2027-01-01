import { BrowserWindow, Menu, clipboard, type ContextMenuParams, type MenuItemConstructorOptions, type WebContents } from 'electron';
import type { DesktopContextMenuRequest } from '../shared/desktop-bridge.js';
import { tMain } from './i18n.js';

export function validateCopyableLinkUrl(raw?: string | null): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

export interface ContextMenuBuilderOptions {
  isEditable?: boolean;
  selectionText?: string;
  x?: number;
  y?: number;
  editFlags?: Partial<ContextMenuParams['editFlags']>;
  misspelledWord?: string;
  dictionarySuggestions?: string[];
  agentId?: string | null;
  includePopout?: boolean;
  includeInspect?: boolean;
  includeReload?: boolean;
  includeSettings?: boolean;
  includeSpotlight?: boolean;
  linkURL?: string;
  language?: string;
}

const MENU_LABELS = {
  en: {
    undo: 'Undo',
    redo: 'Redo',
    cut: 'Cut',
    copy: 'Copy',
    paste: 'Paste',
    selectAll: 'Select All',
    copyLink: 'Copy Link Address',
    openPopout: 'Open Chat Popout',
    toggleSpotlight: 'Toggle Spotlight',
    openSettings: 'Settings…',
    reload: 'Reload',
    inspect: 'Inspect Element',
  },
  zh: {
    undo: '撤销',
    redo: '重做',
    cut: '剪切',
    copy: '复制',
    paste: '粘贴',
    selectAll: '全选',
    copyLink: '复制链接地址',
    openPopout: '独立窗口打开对话',
    toggleSpotlight: '快捷唤起',
    openSettings: '设置…',
    reload: '重新加载',
    inspect: '检查元素',
  },
} as const;

export interface ContextMenuDescriptorItem {
  id?: string;
  label?: string;
  role?: MenuItemConstructorOptions['role'];
  type?: 'normal' | 'separator';
  enabled?: boolean;
}

export function buildContextMenuDescriptors(
  opts: ContextMenuBuilderOptions,
): ContextMenuDescriptorItem[] {
  const items: ContextMenuDescriptorItem[] = [];
  const hasSelection = typeof opts.selectionText === 'string' && opts.selectionText.trim().length > 0;
  const flags = opts.editFlags ?? {};
  const lang = opts.language ?? 'en';
  const labels = {
    undo: tMain('撤销', 'Undo', lang),
    redo: tMain('重做', 'Redo', lang),
    cut: tMain('剪切', 'Cut', lang),
    copy: tMain('复制', 'Copy', lang),
    paste: tMain('粘贴', 'Paste', lang),
    selectAll: tMain('全选', 'Select All', lang),
    copyLink: tMain('复制链接地址', 'Copy Link Address', lang),
    openPopout: tMain('独立窗口打开对话', 'Open Chat Popout', lang),
    toggleSpotlight: tMain('快捷唤起', 'Toggle Spotlight', lang),
    openSettings: tMain('设置…', 'Settings…', lang),
    reload: tMain('重新加载', 'Reload', lang),
    inspect: tMain('检查元素', 'Inspect Element', lang),
  };

  if (opts.isEditable) {
    if (opts.misspelledWord && Array.isArray(opts.dictionarySuggestions) && opts.dictionarySuggestions.length > 0) {
      for (const suggestion of opts.dictionarySuggestions.slice(0, 5)) {
        items.push({ id: `spell:${suggestion}`, label: suggestion, type: 'normal', enabled: true });
      }
      items.push({ type: 'separator' });
    }
    items.push(
      { id: 'undo', label: labels.undo, role: 'undo', enabled: flags.canUndo ?? true },
      { id: 'redo', label: labels.redo, role: 'redo', enabled: flags.canRedo ?? true },
      { type: 'separator' },
      { id: 'cut', label: labels.cut, role: 'cut', enabled: flags.canCut ?? hasSelection },
      { id: 'copy', label: labels.copy, role: 'copy', enabled: flags.canCopy ?? hasSelection },
      { id: 'paste', label: labels.paste, role: 'paste', enabled: flags.canPaste ?? true },
      { id: 'selectAll', label: labels.selectAll, role: 'selectAll', enabled: flags.canSelectAll ?? true },
    );
  } else if (hasSelection) {
    items.push(
      { id: 'copy', label: labels.copy, role: 'copy', enabled: flags.canCopy ?? true },
      { id: 'selectAll', label: labels.selectAll, role: 'selectAll', enabled: flags.canSelectAll ?? true },
    );
  }

  const validLinkUrl = validateCopyableLinkUrl(opts.linkURL);
  if (validLinkUrl) {
    items.push({ id: 'copy-link', label: labels.copyLink, type: 'normal', enabled: true });
  }

  const extraActions: ContextMenuDescriptorItem[] = [];
  if (opts.includePopout && opts.agentId) {
    extraActions.push({ id: 'open-popout', label: labels.openPopout, type: 'normal', enabled: true });
  }
  if (!opts.isEditable) {
    if (opts.includeSpotlight === true) {
      extraActions.push({ id: 'toggle-spotlight', label: labels.toggleSpotlight, type: 'normal', enabled: true });
    }
    if (opts.includeSettings === true) {
      extraActions.push({ id: 'open-settings', label: labels.openSettings, type: 'normal', enabled: true });
    }
    if (opts.includeReload === true) {
      extraActions.push({ id: 'reload', label: labels.reload, type: 'normal', enabled: true });
    }
  }
  if (opts.includeInspect !== false) {
    extraActions.push({ id: 'inspect', label: labels.inspect, type: 'normal', enabled: true });
  }

  if (extraActions.length > 0) {
    if (items.length > 0) {
      items.push({ type: 'separator' });
    }
    items.push(...extraActions);
  }

  return items;
}

export interface ContextMenuCallbacks {
  getActiveAgentId?: (contents: WebContents) => string | null;
  onOpenPopout?: (agentId: string) => void;
  onReload?: (contents: WebContents) => void;
  onOpenSettings?: () => void;
  onToggleSpotlight?: () => void;
  allowInspect?: boolean;
  suppressOnBlank?: boolean;
  getLanguage?: () => string;
}

export function attachWebContentsContextMenu(
  contents: WebContents,
  callbacks: ContextMenuCallbacks = {},
): void {
  contents.on('context-menu', (_event, params) => {
    const url = contents.getURL();
    const frameUrl = typeof params.frameURL === 'string' ? params.frameURL : '';
    if (url.startsWith('rokbot-canvas://') || frameUrl.startsWith('rokbot-canvas://')) {
      return;
    }

    const hasSelection = typeof params.selectionText === 'string' && params.selectionText.trim().length > 0;
    const agentId = callbacks.getActiveAgentId?.(contents) ?? null;
    const validatedLink = validateCopyableLinkUrl(params.linkURL);
    if (callbacks.suppressOnBlank === true && !params.isEditable && !hasSelection && !validatedLink) {
      return;
    }
    const language = callbacks.getLanguage?.() ?? 'en';
    const descriptors = buildContextMenuDescriptors({
      isEditable: params.isEditable,
      selectionText: params.selectionText,
      x: params.x,
      y: params.y,
      editFlags: params.editFlags,
      misspelledWord: params.misspelledWord,
      dictionarySuggestions: params.dictionarySuggestions,
      agentId,
      linkURL: params.linkURL,
      language,
      includePopout: callbacks.suppressOnBlank === true ? false : Boolean(agentId),
      includeInspect: callbacks.suppressOnBlank === true ? callbacks.allowInspect === true : (callbacks.allowInspect ?? true),
      includeReload: callbacks.suppressOnBlank === true ? false : Boolean(callbacks.onReload),
      includeSettings: callbacks.suppressOnBlank === true ? false : Boolean(callbacks.onOpenSettings),
      includeSpotlight: callbacks.suppressOnBlank === true ? false : Boolean(callbacks.onToggleSpotlight),
    });

    if (descriptors.length === 0) return;

    const template: MenuItemConstructorOptions[] = descriptors.map((d) => {
      if (d.type === 'separator') {
        return { type: 'separator' };
      }
      if (d.id?.startsWith('spell:')) {
        const word = d.id.slice('spell:'.length);
        return {
          label: d.label,
          click: () => {
            if (contents.isDestroyed?.()) return;
            contents.replaceMisspelling(word);
          },
        };
      }
      if (d.id === 'copy-link' && validatedLink) {
        return {
          label: d.label,
          click: () => clipboard.writeText(validatedLink),
        };
      }
      if (d.id === 'open-popout' && agentId) {
        return {
          label: d.label,
          click: () => callbacks.onOpenPopout?.(agentId),
        };
      }
      if (d.id === 'toggle-spotlight') {
        return {
          label: d.label,
          click: () => callbacks.onToggleSpotlight?.(),
        };
      }
      if (d.id === 'open-settings') {
        return {
          label: d.label,
          click: () => callbacks.onOpenSettings?.(),
        };
      }
      if (d.id === 'reload') {
        return {
          label: d.label,
          click: () => {
            if (contents.isDestroyed?.()) return;
            if (callbacks.onReload) callbacks.onReload(contents);
            else contents.reload();
          },
        };
      }
      if (d.id === 'inspect') {
        return {
          label: d.label,
          click: () => {
            if (contents.isDestroyed?.()) return;
            contents.inspectElement(params.x, params.y);
          },
        };
      }
      return {
        label: d.label,
        role: d.role,
        enabled: d.enabled,
      };
    });

    const win = BrowserWindow.fromWebContents(contents) ?? undefined;
    const menu = Menu.buildFromTemplate(template);
    menu.popup({ window: win, x: params.x, y: params.y });
  });
}

export function showProgrammaticContextMenu(
  contents: WebContents,
  req: DesktopContextMenuRequest | undefined,
  callbacks: ContextMenuCallbacks = {},
): Promise<string | null> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (id: string | null) => {
      if (settled) return;
      settled = true;
      resolve(id);
    };

    const customItems = req?.items;
    const template: MenuItemConstructorOptions[] = [];

    if (Array.isArray(customItems) && customItems.length > 0) {
      for (const item of customItems) {
        if (item.type === 'separator') {
          template.push({ type: 'separator' });
        } else {
          template.push({
            label: item.label,
            enabled: item.enabled ?? true,
            click: () => finish(item.id),
          });
        }
      }
    } else {
      const agentId = req?.agentId ?? callbacks.getActiveAgentId?.(contents) ?? null;
      const descriptors = buildContextMenuDescriptors({
        isEditable: req?.isEditable,
        selectionText: req?.selectedText,
        x: req?.x,
        y: req?.y,
        agentId,
        includePopout: Boolean(agentId),
        includeInspect: callbacks.allowInspect ?? true,
        includeReload: Boolean(callbacks.onReload),
        includeSettings: Boolean(callbacks.onOpenSettings),
        includeSpotlight: Boolean(callbacks.onToggleSpotlight),
      });
      for (const d of descriptors) {
        if (d.type === 'separator') {
          template.push({ type: 'separator' });
        } else if (d.id === 'open-popout' && agentId) {
          template.push({
            label: d.label,
            click: () => {
              callbacks.onOpenPopout?.(agentId);
              finish('open-popout');
            },
          });
        } else if (d.id === 'toggle-spotlight') {
          template.push({
            label: d.label,
            click: () => {
              callbacks.onToggleSpotlight?.();
              finish('toggle-spotlight');
            },
          });
        } else if (d.id === 'open-settings') {
          template.push({
            label: d.label,
            click: () => {
              callbacks.onOpenSettings?.();
              finish('open-settings');
            },
          });
        } else if (d.id === 'reload') {
          template.push({
            label: d.label,
            click: () => {
              if (contents.isDestroyed?.()) {
                finish(null);
                return;
              }
              if (callbacks.onReload) callbacks.onReload(contents);
              else contents.reload();
              finish('reload');
            },
          });
        } else if (d.id === 'inspect') {
          template.push({
            label: d.label,
            click: () => {
              if (contents.isDestroyed?.()) {
                finish(null);
                return;
              }
              if (typeof req?.x === 'number' && typeof req?.y === 'number') {
                contents.inspectElement(req.x, req.y);
              }
              finish('inspect');
            },
          });
        } else {
          template.push({
            label: d.label,
            enabled: d.enabled,
            click: () => {
              if (contents.isDestroyed?.()) {
                finish(null);
                return;
              }
              if (d.role === 'copy') contents.copy();
              else if (d.role === 'cut') contents.cut();
              else if (d.role === 'paste') contents.paste();
              else if (d.role === 'selectAll') contents.selectAll();
              else if (d.role === 'undo') contents.undo();
              else if (d.role === 'redo') contents.redo();
              else if (d.role === 'delete') contents.delete();
              finish(d.id ?? null);
            },
          });
        }
      }
    }

    if (template.length === 0) {
      finish(null);
      return;
    }

    const win = BrowserWindow.fromWebContents(contents) ?? undefined;
    const menu = Menu.buildFromTemplate(template);
    menu.popup({
      window: win,
      ...(typeof req?.x === 'number' && typeof req?.y === 'number'
        ? { x: Math.round(req.x), y: Math.round(req.y) }
        : {}),
      callback: () => finish(null),
    });
  });
}
