import { beforeEach, describe, expect, it, vi } from 'vitest';

const { mockWriteText, mockBuildFromTemplate, mockPopup, mockFromWebContents } = vi.hoisted(() => ({
  mockWriteText: vi.fn(),
  mockBuildFromTemplate: vi.fn((template: unknown[]) => ({
    template,
    popup: mockPopup,
  })),
  mockPopup: vi.fn(),
  mockFromWebContents: vi.fn(() => undefined),
}));

vi.mock('electron', () => ({
  BrowserWindow: {
    fromWebContents: mockFromWebContents,
  },
  Menu: {
    buildFromTemplate: mockBuildFromTemplate,
  },
  clipboard: {
    writeText: mockWriteText,
  },
}));

import {
  attachWebContentsContextMenu,
  buildContextMenuDescriptors,
  validateCopyableLinkUrl,
} from '../src/main/context-menu.js';

describe('Round 6 B2: Desktop Context Menu Copy Link Address', () => {
  beforeEach(() => {
    mockWriteText.mockClear();
    mockBuildFromTemplate.mockClear();
    mockPopup.mockClear();
  });

  it('validates http/https URLs strictly and rejects unsafe or malformed protocols', () => {
    expect(validateCopyableLinkUrl(' https://rokbot.dev/docs?a=1#top ')).toBe(
      'https://rokbot.dev/docs?a=1#top',
    );
    expect(validateCopyableLinkUrl('http://localhost:18990/admin')).toBe(
      'http://localhost:18990/admin',
    );
    expect(validateCopyableLinkUrl('javascript:alert(1)')).toBeNull();
    expect(validateCopyableLinkUrl('file:///etc/passwd')).toBeNull();
    expect(validateCopyableLinkUrl('data:text/html,<script>alert(1)</script>')).toBeNull();
    expect(validateCopyableLinkUrl('rokbot-canvas://bot/cnv-1/index.html')).toBeNull();
    expect(validateCopyableLinkUrl('not a url')).toBeNull();
    expect(validateCopyableLinkUrl('')).toBeNull();
    expect(validateCopyableLinkUrl(undefined)).toBeNull();
  });

  it('emits Copy Link Address for valid http/https linkURL regardless of selectionText', () => {
    const noSelection = buildContextMenuDescriptors({
      isEditable: false,
      selectionText: '',
      linkURL: 'https://rokbot.dev/guide',
      includeInspect: false,
    });
    expect(noSelection).toEqual([
      { id: 'copy-link', label: 'Copy Link Address', type: 'normal', enabled: true },
    ]);

    const withSelection = buildContextMenuDescriptors({
      isEditable: false,
      selectionText: 'guide',
      linkURL: 'http://127.0.0.1:8080/health',
      includeInspect: true,
    });
    expect(withSelection.map((i) => i.id).filter(Boolean)).toEqual([
      'copy',
      'selectAll',
      'copy-link',
      'inspect',
    ]);

    const unsafeLink = buildContextMenuDescriptors({
      isEditable: false,
      selectionText: '',
      linkURL: 'javascript:alert(1)',
      includeInspect: false,
    });
    expect(unsafeLink).toEqual([]);
  });

  it('writes validated link URL to clipboard when Copy Link Address is clicked', () => {
    let contextMenuHandler: ((ev: unknown, params: Record<string, unknown>) => void) | undefined;
    const fakeContents = {
      getURL: () => 'rokbot-app://app/index.html',
      on: vi.fn((event: string, cb: (ev: unknown, params: Record<string, unknown>) => void) => {
        if (event === 'context-menu') {
          contextMenuHandler = cb;
        }
      }),
    };

    attachWebContentsContextMenu(fakeContents as never);
    expect(contextMenuHandler).toBeDefined();

    contextMenuHandler?.({}, {
      isEditable: false,
      selectionText: '',
      linkURL: '  https://rokbot.dev/docs/api  ',
      x: 42,
      y: 84,
      frameURL: 'rokbot-app://app/index.html',
    });

    expect(mockBuildFromTemplate).toHaveBeenCalledTimes(1);
    const builtTemplate = mockBuildFromTemplate.mock.calls[0]![0] as Array<{
      label?: string;
      click?: () => void;
    }>;
    const copyLinkItem = builtTemplate.find((item) => item.label === 'Copy Link Address');
    expect(copyLinkItem).toBeDefined();
    copyLinkItem?.click?.();
    expect(mockWriteText).toHaveBeenCalledWith('https://rokbot.dev/docs/api');

    // Canvas frames continue to bypass Electron host context menu
    mockBuildFromTemplate.mockClear();
    contextMenuHandler?.({}, {
      isEditable: false,
      selectionText: '',
      linkURL: 'https://rokbot.dev/docs/api',
      x: 10,
      y: 20,
      frameURL: 'rokbot-canvas://bot-1/app/index.html',
    });
    expect(mockBuildFromTemplate).not.toHaveBeenCalled();
  });
});
