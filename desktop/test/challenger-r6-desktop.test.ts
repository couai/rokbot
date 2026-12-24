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

describe('Challenger R6 Desktop Probes (B2 context-menu copy-link)', () => {
  beforeEach(() => {
    mockWriteText.mockClear();
    mockBuildFromTemplate.mockClear();
    mockPopup.mockClear();
  });

  it('rejects dangerous/non-http schemes and accepts trimmed/uppercase http(s) URLs', () => {
    const rejected = [
      'javascript:alert(1)',
      '  JAVASCRIPT:alert(document.cookie)  ',
      'data:text/html,<script>alert(1)</script>',
      'file:///etc/passwd',
      'rokbot-canvas://app/1',
      'vbscript:msgbox(1)',
      'blob:https://example.com/123',
      '   ',
      null,
      undefined,
    ];
    for (const url of rejected) {
      expect(validateCopyableLinkUrl(url), `url: ${String(url)}`).toBeNull();
    }

    expect(validateCopyableLinkUrl('http://localhost:18990/web?x=1')).toBe(
      'http://localhost:18990/web?x=1',
    );
    expect(validateCopyableLinkUrl('HTTPS://example.com')).toBe('https://example.com/');
    expect(validateCopyableLinkUrl('  https://example.com/a/b?k=v#h  ')).toBe(
      'https://example.com/a/b?k=v#h',
    );
  });

  it('emits Copy Link Address for valid linkURL both with and without selectionText (and in editable contexts)', () => {
    const noSelection = buildContextMenuDescriptors({
      isEditable: false,
      selectionText: '',
      linkURL: 'http://localhost:18990/web?x=1',
      includeInspect: false,
    });
    expect(noSelection.map((i) => i.id)).toEqual(['copy-link']);

    const withSelection = buildContextMenuDescriptors({
      isEditable: false,
      selectionText: 'open web',
      linkURL: 'HTTPS://example.com',
      includeInspect: false,
    });
    expect(withSelection.map((i) => i.id)).toEqual(['copy', 'selectAll', 'copy-link']);

    const inEditable = buildContextMenuDescriptors({
      isEditable: true,
      selectionText: '',
      linkURL: '  https://example.com/path  ',
      includeInspect: false,
    });
    expect(inEditable.map((i) => i.id).filter(Boolean)).toContain('copy-link');
  });

  it('writes normalized URL to clipboard and keeps rokbot-canvas:// bypassed', () => {
    let handler: ((ev: unknown, params: Record<string, unknown>) => void) | undefined;
    let currentUrl = 'rokbot-app://app/index.html';
    const fakeContents = {
      getURL: () => currentUrl,
      on: vi.fn((event: string, cb: (ev: unknown, params: Record<string, unknown>) => void) => {
        if (event === 'context-menu') handler = cb;
      }),
    };

    attachWebContentsContextMenu(fakeContents as never);

    handler?.({}, {
      isEditable: false,
      selectionText: '',
      linkURL: '  HTTPS://example.com/docs?x=1  ',
      x: 10,
      y: 20,
      frameURL: 'rokbot-app://app/index.html',
    });

    const template = mockBuildFromTemplate.mock.calls[0]![0] as Array<{
      label?: string;
      click?: () => void;
    }>;
    const item = template.find((t) => t.label === 'Copy Link Address');
    expect(item).toBeDefined();
    item?.click?.();
    expect(mockWriteText).toHaveBeenCalledWith('https://example.com/docs?x=1');

    // Canvas top-level URL also bypassed
    mockBuildFromTemplate.mockClear();
    currentUrl = 'rokbot-canvas://app/1';
    handler?.({}, {
      isEditable: false,
      selectionText: 'select',
      linkURL: 'https://example.com',
      x: 5,
      y: 5,
      frameURL: '',
    });
    expect(mockBuildFromTemplate).not.toHaveBeenCalled();
  });
});
