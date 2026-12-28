import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentSummary } from '@rokbot/protocol';
import { Sidebar } from '@/components/workspace/Sidebar';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';

function makeAgent(id: string, name: string): AgentSummary {
  return {
    id,
    name,
    title: 'Assistant',
    description: '',
    role: 'assistant',
    createdAtMs: 1000,
    updatedAtMs: 1000,
    isActive: false,
    isRunning: false,
    isComposingMessage: false,
    lastEntry: { kind: 'text', text: 'Latest reply' },
    lastMessageId: null,
    lastMessagePreview: 'Latest reply',
    lastMessagePreviewSource: null,
    lastMessageAuthorId: null,
    newestEntryId: null,
    hasUnread: false,
    unreadCount: 0,
    lastViewedAt: 0,
    lastActivityAt: 1000,
    awaitingUserResponse: null,
    notificationsEnabled: false,
    notifyOnUpdatesEnabled: true,
    isHiddenFromSidebar: false,
    origin: 'user',
    isGroup: false,
    memberIds: [],
  };
}

function createMockDataTransfer() {
  const store = new Map<string, string>();
  const makeTypes = () => {
    const keys = Array.from(store.keys());
    // Simulate a DOMStringList-like object without `.includes()`.
    return Object.assign({}, keys, {
      length: keys.length,
      [Symbol.iterator]: function* () {
        yield* keys;
      },
    }) as unknown as readonly string[];
  };
  return {
    effectAllowed: 'none',
    dropEffect: 'none',
    setData(type: string, value: string) {
      store.set(type, value);
    },
    getData(type: string) {
      return store.get(type) ?? '';
    },
    get types() {
      return makeTypes();
    },
  };
}

function mockSectionRect(el: HTMLElement, top = 100, height = 100) {
  Object.defineProperty(el, 'getBoundingClientRect', {
    configurable: true,
    value: () => ({
      x: 0,
      y: top,
      left: 0,
      top,
      right: 240,
      bottom: top + height,
      width: 240,
      height,
      toJSON: () => ({}),
    }),
  });
}

function dispatchDrag(
  el: HTMLElement,
  type: 'dragstart' | 'dragover' | 'drop',
  dataTransfer: ReturnType<typeof createMockDataTransfer>,
  clientY?: number,
) {
  const ev = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    ...(clientY !== undefined ? { clientY } : {}),
  });
  Object.defineProperty(ev, 'dataTransfer', { value: dataTransfer });
  fireEvent(el, ev);
}

describe('Sidebar custom section drag-and-drop reordering', () => {
  const initialSections = [
    { id: 'sec-1', name: 'Core', agentIds: ['bot-2'] },
    { id: 'sec-2', name: 'Ops', agentIds: ['bot-3'] },
    { id: 'sec-3', name: 'Design', agentIds: [] },
  ];

  let updateHostSettingsSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    localStorage.clear();
    updateHostSettingsSpy = vi.fn().mockImplementation(async (patch) => {
      const cur = useSessionStore.getState().hostSettings;
      useSessionStore.setState({ hostSettings: { ...cur, ...patch } });
    });

    useSessionStore.setState({
      initialized: true,
      authenticated: true,
      accounts: [],
      activeAccount: {
        id: 'acc-admin',
        gatewayUrl: 'http://127.0.0.1:18990',
        deviceId: 'dev-1',
        label: 'Admin',
        pairedAt: 1,
        user: { id: 'u1', username: 'admin', displayName: 'Admin', role: 'admin' },
      },
      lang: 'en',
      appearance: 'light',
      hostSettings: {
        pinnedAgentIds: [],
        sidebarSections: initialSections.map((s) => ({ ...s, agentIds: [...s.agentIds] })),
        notifications: { isEnabled: false },
      },
      updateHostSettings: updateHostSettingsSpy,
    });

    useRosterStore.setState({
      agents: [
        makeAgent('bot-1', 'Alpha'),
        makeAgent('bot-2', 'Beta'),
        makeAgent('bot-3', 'Gamma'),
      ],
      selectedAgentId: 'bot-1',
      listArrangement: 'official',
      collapsedSections: { pending: false, running: false, unread: false, read: false, custom: {} },
    });

    useUiStore.setState({ toasts: [] });
  });

  it('reorders sections when dragging a section header onto the bottom/top half of another section', async () => {
    render(<Sidebar />);
    const header1 = screen.getByTestId('sidebar-section-header-sec-1');
    const sec2 = screen.getByTestId('sidebar-section-sec-2');
    mockSectionRect(sec2, 100, 100);

    const dt1 = createMockDataTransfer();
    dispatchDrag(header1, 'dragstart', dt1);
    dispatchDrag(sec2, 'dragover', dt1, 180);
    dispatchDrag(sec2, 'drop', dt1, 180);

    await waitFor(() => {
      expect(updateHostSettingsSpy).toHaveBeenCalledTimes(1);
    });
    expect(updateHostSettingsSpy.mock.calls[0]?.[0]?.sidebarSections.map((s: { id: string }) => s.id)).toEqual([
      'sec-2',
      'sec-1',
      'sec-3',
    ]);

    const header3 = screen.getByTestId('sidebar-section-header-sec-3');
    const sec2After = screen.getByTestId('sidebar-section-sec-2');
    mockSectionRect(sec2After, 100, 100);

    const dt2 = createMockDataTransfer();
    dispatchDrag(header3, 'dragstart', dt2);
    dispatchDrag(sec2After, 'dragover', dt2, 120);
    dispatchDrag(sec2After, 'drop', dt2, 120);

    await waitFor(() => {
      expect(updateHostSettingsSpy).toHaveBeenCalledTimes(2);
    });
    expect(updateHostSettingsSpy.mock.calls[1]?.[0]?.sidebarSections.map((s: { id: string }) => s.id)).toEqual([
      'sec-3',
      'sec-2',
      'sec-1',
    ]);
  });

  it('skips persisting when dropping onto a neighbor position that keeps the same order', () => {
    render(<Sidebar />);
    const header1 = screen.getByTestId('sidebar-section-header-sec-1');
    const sec2 = screen.getByTestId('sidebar-section-sec-2');
    mockSectionRect(sec2, 100, 100);

    const dt = createMockDataTransfer();
    dispatchDrag(header1, 'dragstart', dt);
    dispatchDrag(sec2, 'dragover', dt, 120);
    dispatchDrag(sec2, 'drop', dt, 120);

    expect(updateHostSettingsSpy).not.toHaveBeenCalled();
  });

  it('does not trigger section drag when dragging a bot row inside a custom section', () => {
    render(<Sidebar />);
    const sec1 = screen.getByTestId('sidebar-section-sec-1');
    const botRow = screen.getByTestId('sidebar-agent-bot-2');
    const sec2 = screen.getByTestId('sidebar-section-sec-2');
    mockSectionRect(sec2, 100, 100);

    expect(sec1.getAttribute('draggable')).toBeNull();

    const dt = createMockDataTransfer();
    dispatchDrag(botRow, 'dragstart', dt);
    expect(dt.getData('text/plain')).toBe('bot-2');
    expect(dt.getData('application/x-rok-section')).toBe('');

    dispatchDrag(sec2, 'dragover', dt, 180);
    dispatchDrag(sec2, 'drop', dt, 180);

    expect(updateHostSettingsSpy).not.toHaveBeenCalled();
  });

  it('disables section header dragging while renaming the section', async () => {
    render(<Sidebar />);
    const header1 = screen.getByTestId('sidebar-section-header-sec-1');
    expect(header1).toHaveAttribute('draggable', 'true');

    await userEvent.click(screen.getByTestId('sidebar-section-rename-sec-1'));
    expect(header1).toHaveAttribute('draggable', 'false');
  });
});
