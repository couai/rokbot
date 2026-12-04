// Session list arrangement, appended to the original 1.2.3 app module (desktop and Web).
// "default" keeps the official sidebar: pinned Bots, the user's sections, row recency.
// "activity" lists Bots by their last chat message, newest first, in the four groups of the
// Android client, in its order:
//   Needs attention (pendingAction / awaitingUserResponse) -> In progress (isRunning /
//   isComposingMessage) -> Unread (hasUnread / unreadThreadCount) -> Read.
// The groups and the membership rule come from mac/clients/desktop/list-groups.cjs (prepended
// ahead of this file by the recipe), so the desktop and the Android list cannot drift apart.
// Signals follow the official client: awaitingUserResponse is "Needs attention", isRunning /
// isComposingMessage is "working", hasUnread / unreadThreadCount is "Unread". The Host adds
// pendingAction (open cards) and lastMessageAt (host/runtime/list-arrangement.mjs).
const ROK_LIST_STORAGE_KEY = 'rokbot.listArrangement.v1';
const ROK_LIST_MODES = ['default', 'activity'];
const ROK_LIST_GROUPS = RokBotListGroups.LIST_GROUPS.map(group => ({
  id: `rokbot:${group.kind}`, kind: group.kind, zh: group.zh, en: group.en,
}));

function rokListIsGroupId(id) {
  return typeof id === 'string' && ROK_LIST_GROUPS.some(group => group.id === id);
}

/** The Android membership rule (mac/clients/desktop/list-groups.cjs). */
function rokListGroupOf(agent) {
  return RokBotListGroups.groupOf(agent);
}

/** The agents in list order and the non-empty groups that hold them. */
function rokArrangeAgents(agents) {
  const { agents: ordered, groups } = RokBotListGroups.arrangeAgents(agents);
  const idOf = kind => ROK_LIST_GROUPS.find(group => group.kind === kind).id;
  return { agents: ordered, groups: groups.map(group => ({ id: idOf(group.kind), kind: group.kind, agentIds: group.agentIds })) };
}

function rokListGroupName(id, text) {
  const group = ROK_LIST_GROUPS.find(item => item.id === id);
  if (!group) return '';
  return typeof text === 'function' ? text(group.zh, group.en) : group.en;
}

/** Sidebar sections for the groups, in the shape of the official sections store. */
function rokListSections(groups, collapsed, text) {
  return groups.map(group => ({ id: group.id, name: rokListGroupName(group.id, text), agentIds: group.agentIds,
    isCollapsed: collapsed.includes(group.id) }));
}

/**
 * When the last chat message was written; a Bot without messages ranks on its creation. Kept for
 * the recipe's rank hook and the tests; the ordering itself is the shared helper's.
 */
function rokListLastMessageAt(agent) {
  return RokBotListGroups.lastMessageAt(agent);
}

function rokListParse(raw) {
  try {
    const value = JSON.parse(raw ?? 'null');
    const mode = ROK_LIST_MODES.includes(value?.mode) ? value.mode : 'default';
    const collapsed = Array.isArray(value?.collapsed) ? value.collapsed.filter(rokListIsGroupId) : [];
    return { mode, collapsed: [...new Set(collapsed)] };
  } catch {
    return { mode: 'default', collapsed: [] };
  }
}

/** One store per page: the mode and folded groups, saved in localStorage and shared across tabs. */
function rokCreateListStore(storage, events) {
  let state = rokListParse(storage?.getItem?.(ROK_LIST_STORAGE_KEY));
  const listeners = new Set();
  const publish = next => {
    if (next.mode === state.mode && next.collapsed.join('\n') === state.collapsed.join('\n')) return;
    state = next;
    for (const listener of [...listeners]) listener();
  };
  const save = next => {
    try { storage?.setItem?.(ROK_LIST_STORAGE_KEY, JSON.stringify(next)); } catch {}
    publish(next);
  };
  events?.addEventListener?.('storage', event => {
    if (event?.key === ROK_LIST_STORAGE_KEY) publish(rokListParse(event.newValue));
  });
  return {
    getSnapshot: () => state,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    getMode: () => state.mode,
    setMode(mode) { if (ROK_LIST_MODES.includes(mode)) save({ ...state, mode }); },
    toggle() { save({ ...state, mode: state.mode === 'activity' ? 'default' : 'activity' }); },
    isCollapsed: id => state.collapsed.includes(id),
    setCollapsed(id, collapsed) {
      if (!rokListIsGroupId(id) || state.collapsed.includes(id) === Boolean(collapsed)) return;
      save({ ...state, collapsed: collapsed ? [...state.collapsed, id] : state.collapsed.filter(item => item !== id) });
    },
  };
}

function rokListStore() {
  const scope = globalThis;
  if (!scope.__rokListArrangement) {
    let storage = null;
    try { storage = scope.localStorage ?? null; } catch {}
    scope.__rokListArrangement = rokCreateListStore(storage, scope.window ?? null);
  }
  return scope.__rokListArrangement;
}

/** Section edits never reach the Host for the generated groups (rename, delete, move, assign). */
function rokListGuardEdits(edit) {
  if (edit == null || typeof edit !== 'object') return edit;
  const touchesGroup = value => rokListIsGroupId(value) || (Array.isArray(value) && value.some(rokListIsGroupId));
  const guarded = {};
  for (const key of Object.keys(edit)) {
    const value = edit[key];
    guarded[key] = typeof value === 'function'
      ? (...args) => (args.some(touchesGroup) ? null : value.apply(edit, args))
      : value;
  }
  return guarded;
}

/** The sidebar inputs for the chosen arrangement; "default" leaves them untouched. */
function rokArrangeSidebar(input, state, text) {
  if (state?.mode !== 'activity') return input;
  const { agents, groups } = rokArrangeAgents(input.visibleAgents);
  const store = rokListStore();
  const setSectionCollapsed = input.setSectionCollapsed;
  return {
    visibleAgents: agents,
    sidebarSections: rokListSections(groups, state.collapsed, text),
    setSectionCollapsed: (id, collapsed) => (rokListIsGroupId(id) ? store.setCollapsed(id, collapsed) : setSectionCollapsed?.(id, collapsed)),
    editSections: rokListGuardEdits(input.editSections),
  };
}

// React glue for the app module (Z is its React).
function RokUseListArrangement() {
  const store = rokListStore();
  return Z.useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}

function RokUseArrangedSidebar(input) {
  const state = RokUseListArrangement();
  const { visibleAgents, sidebarSections, setSectionCollapsed, editSections } = input;
  return Z.useMemo(() => rokArrangeSidebar({ visibleAgents, sidebarSections, setSectionCollapsed, editSections }, state, grokText),
    [state, visibleAgents, sidebarSections, setSectionCollapsed, editSections]);
}

// Settings reads the same store before the sidebar first renders.
try { rokListStore(); } catch {}

// Quick toggle in the list header, left of Search: the official round header button (Wf) with
// its selected state, the official tooltip (Ym) and the header button style (B5.newButton).
// It reads and writes the same store as Settings > General > Chat list.
// Draws a bell glyph on the 16 px grid of the official icons with their ~1.3 px stroke;
// the bell body fills in while the arrangement is on.
const ROK_LIST_TOGGLE_CLASS = 'rokbot-list-mode-toggle';
const ROK_LIST_ICON_CLASS = 'sand-kit-icon sand-3nfvp2 sand-6s0dn4 sand-l56j7k sand-2lah0s sand-1heor9g sand-w4jnvo sand-1qx5ct2';

function rokListToggleText(isOn, text) {
  const say = typeof text === 'function' ? text : (zh, en) => en;
  return {
    label: say('按最后消息时间排列', 'Sort by last message'),
    tooltip: isOn ? say('恢复默认排序', 'Back to the default order') : say('按最后消息时间排列', 'Sort by last message'),
  };
}

function RokBellGlyph({ isOn }) {
  const line = (width = 1.3, fill = 'none') => ({ fill, stroke: 'currentColor', strokeWidth: width, strokeLinecap: 'round', strokeLinejoin: 'round' });
  const parts = [
    // Bell body: outlined while off, filled while on.
    Q.jsx('path', { d: 'M8 2.2a3.8 3.8 0 0 0-3.8 3.8v2.5c0 .9-.4 1.8-1.1 2.4l-.4.4h10.6l-.4-.4c-.7-.6-1.1-1.5-1.1-2.4V6A3.8 3.8 0 0 0 8 2.2Z', ...line(1.3, isOn ? 'currentColor' : 'none') }, 'body'),
    // Bell clapper.
    Q.jsx('path', { d: 'M6.4 13.1a1.7 1.7 0 0 0 3.2 0', ...line(1.3) }, 'clapper'),
  ];
  return Q.jsx('span', {
    'aria-hidden': true, className: ROK_LIST_ICON_CLASS, 'data-size': 'lg', 'data-rokbot-icon': 'bell',
    children: Q.jsx('svg', { width: 16, height: 16, viewBox: '0 0 16 16', focusable: 'false', 'aria-hidden': true, children: parts }),
  });
}

function RokListModeButton() {
  const state = RokUseListArrangement();
  const store = rokListStore();
  const isOn = state.mode === 'activity';
  const { label, tooltip } = rokListToggleText(isOn, grokText);
  return Q.jsx(Ym, { content: tooltip, children: Q.jsx(Wf, {
    'aria-label': label, 'aria-pressed': isOn, isSelected: isOn, className: ROK_LIST_TOGGLE_CLASS,
    'data-rokbot-list-mode': state.mode, glyph: Q.jsx(RokBellGlyph, { isOn }), onClick: () => store.toggle(),
    style: B5.newButton,
  }) });
}
