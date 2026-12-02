// Session list grouping, shared by the desktop apps (Windows, macOS, Linux) and the Web client.
//
// One source of truth for "sort by last message": the groups, their order and the row each Bot
// belongs to are exactly the Android arrangement (android/patchers/hermes-settings.mjs
// listGroupEdits, ListArrangement.java):
//
//   Needs attention (pendingAction / awaitingUserResponse)
//   -> In progress (isRunning / isComposingMessage)
//   -> Unread (hasUnread / unreadThreadCount > 0)
//   -> Read
//
// checked in that order, and rows keep the order the list already has: each group lists its Bots
// in the order they arrive, and the client's own recency ranking places each group's Bots on
// their last message (lastMessageAt, else the official activity time). The desktop extension
// (windows/tools/desktop-recipes/extensions/list-arrangement.js) reads this module, and
// windows/tools/desktop-recipes-list-arrangement.test.mjs ties its output to the Android tests.
// Plain script (no import/export), so the Web bundle can ship it as an ES module copy
// (web/patchers/patch.mjs sharedAssets) while the desktop extension and Node tests load it
// as CommonJS.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module && module.exports) module.exports = api;
  if (root && typeof root === 'object') root.RokBotListGroups = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  /** The four groups, in the Android order, with the Android titles. */
  const LIST_GROUPS = [
    { id: 'pending', kind: 'pending', zh: '待处理', en: 'Needs attention' },
    { id: 'running', kind: 'running', zh: '进行中', en: 'In progress' },
    { id: 'unread', kind: 'unread', zh: '未读', en: 'Unread' },
    { id: 'read', kind: 'read', zh: '已读', en: 'Read' },
  ];

  function number(value) {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  }

  const isSet = value => value != null && value !== false;

  /** Android FeedbackSheet: pendingAction != null || awaitingUserResponse != null. */
  function needsAttention(agent) {
    return isSet(agent?.pendingAction) || isSet(agent?.awaitingUserResponse);
  }

  /** Android FeedbackSheet: isRunning === true || isComposingMessage === true. */
  function inProgress(agent) {
    return agent?.isRunning === true || agent?.isComposingMessage === true;
  }

  /** Android FeedbackSheet: hasUnread === true || unreadThreadCount > 0. */
  function hasUnread(agent) {
    return agent?.hasUnread === true || number(agent?.unreadThreadCount) > 0;
  }

  /** The group a Bot belongs to; the checks run in the Android order. */
  function groupOf(agent) {
    if (needsAttention(agent)) return 'pending';
    if (inProgress(agent)) return 'running';
    return hasUnread(agent) ? 'unread' : 'read';
  }

  /** When the last chat message was written; a Bot without messages ranks on its creation. */
  function lastMessageAt(agent) {
    const at = Math.max(number(agent?.lastMessageAt), number(agent?.lastActivityAt));
    return at > 0 ? at : number(agent?.createdAt);
  }

  /** The rows in list order and the non-empty groups that hold them. */
  function arrangeAgents(agents, { rank = null } = {}) {
    const order = kind => LIST_GROUPS.findIndex(group => group.kind === kind);
    const rows = (Array.isArray(agents) ? agents : []).filter(agent => agent != null && typeof agent.id === 'string');
    const keyed = rows.map((agent, index) => ({
      agent,
      index,
      group: order(groupOf(agent)),
      byRank: typeof rank === 'function' ? number(rank(agent)) : null,
      at: lastMessageAt(agent),
    }));
    // Android keeps the list's own order inside a group (its recency ranking already sent the
    // newest message first). The same rule here with the shared helper, so either alone suffices.
    keyed.sort((a, b) => a.group - b.group || b.at - a.at || a.index - b.index);
    const groups = LIST_GROUPS.map((group, index) => ({
      id: group.id,
      kind: group.kind,
      agentIds: keyed.filter(item => item.group === index).map(item => item.agent.id),
    })).filter(group => group.agentIds.length > 0);
    return { agents: keyed.map(item => item.agent), groups };
  }

  function groupName(id, text) {
    const group = LIST_GROUPS.find(item => item.id === id || item.kind === id);
    if (!group) return '';
    return typeof text === 'function' ? text(group.zh, group.en) : group.en;
  }

  function isGroupId(id) {
    return typeof id === 'string' && LIST_GROUPS.some(group => group.id === id);
  }

  return { LIST_GROUPS, needsAttention, inProgress, hasUnread, groupOf, lastMessageAt, arrangeAgents, groupName, isGroupId };
});
