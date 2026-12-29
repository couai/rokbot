import React from 'react';
import { cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MarkdownContent } from '@/components/chat/MarkdownContent';
import {
  normalizeInlineRichPreview,
  parseInlineRichSegments,
  stripMarkdownForPreview,
} from '@/lib/i18n';
import { useChatStore } from '@/stores/chat-store';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';

describe('MarkdownContent & preview CommonMark underscore and single-dollar math guards', () => {
  beforeEach(() => {
    useSessionStore.setState({
      initialized: true,
      authenticated: true,
      hostId: 'host-md-underscore',
      lang: 'zh',
      appearance: 'light',
      connectionState: 'open',
      hostSettings: { pinnedAgentIds: [], sidebarSections: [], notifications: { isEnabled: false } },
    });
    useRosterStore.setState({ agents: [], selectedAgentId: null });
    useUiStore.setState({ toasts: [], activeContextEntryId: null });
    useChatStore.setState({
      entriesByAgent: {},
      draftByAgent: {},
      multiSelectMode: false,
      selectedEntryIds: [],
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('preserves intraword underscores without <em> or KaTeX mangling in plain and $-prefixed env-var messages', () => {
    const plainMsg =
      '用户刚说新增了 MIMO_TOKEN。Vault元数据确认secret名称mimo、envVarNameMIMO_TOKEN、global。请继续安全部署到香港 – 1VPS … 适配层用 MIMO_API_KEY 读取，需在服务配置映射 MIMO_API_TOKEN；设置 ADAPTER_TOKEN 随机值';
    const dollarMsg =
      '用户刚说新增了 $MIMO_TOKEN。Vault元数据确认secret名称mimo、envVarName $MIMO_TOKEN、global。请继续安全部署到香港 – 1VPS … 适配层用 $MIMO_API_KEY 读取，需在服务配置映射 $MIMO_API_TOKEN；设置 $ADAPTER_TOKEN 随机值';

    for (const msg of [plainMsg, dollarMsg]) {
      for (const streaming of [false, true]) {
        const { container } = render(<MarkdownContent content={msg} streaming={streaming} />);
        expect(container.querySelector('em')).toBeNull();
        expect(container.querySelector('strong')).toBeNull();
        expect(container.querySelector('.katex')).toBeNull();
        expect(container.textContent).toContain('MIMO_TOKEN');
        expect(container.textContent).toContain('MIMO_API_KEY');
        expect(container.textContent).toContain('MIMO_API_TOKEN');
        expect(container.textContent).toContain('ADAPTER_TOKEN');
        cleanup();
      }
    }
  });

  it('enforces CommonMark intraword underscore rules while keeping valid emphasis, links, and inline code intact', () => {
    const nonEmphasisCases = [
      'A_B',
      'foo_bar',
      'a_b_c',
      'foo_bar_baz',
      'a__b__c',
      'foo__bar_baz',
      '中文_foo_中文',
      '中文__foo__中文',
      '单个 _',
      'MIMO_...',
    ];

    for (const text of nonEmphasisCases) {
      const { container } = render(<MarkdownContent content={text} />);
      expect(container.querySelector('em'), `unexpected <em> for ${text}`).toBeNull();
      expect(container.querySelector('strong'), `unexpected <strong> for ${text}`).toBeNull();
      expect(container.textContent).toBe(text);
      cleanup();
    }

    const { container: validEm } = render(<MarkdownContent content="_斜体_ 和 __粗体__ 和 __x__ 和 _foo_bar_" />);
    expect(Array.from(validEm.querySelectorAll('em')).map((el) => el.textContent)).toEqual([
      '斜体',
      'foo_bar',
    ]);
    expect(Array.from(validEm.querySelectorAll('strong')).map((el) => el.textContent)).toEqual([
      '粗体',
      'x',
    ]);

    const { container: linksAndCode } = render(
      <MarkdownContent content="[x](http://a_b.com/c_d) `MIMO_TOKEN` http://a_b.com/$MIMO_TOKEN" />,
    );
    expect(linksAndCode.querySelector('em')).toBeNull();
    expect(linksAndCode.querySelector('.katex')).toBeNull();
    expect(linksAndCode.querySelector('a')?.getAttribute('href')).toBe('http://a_b.com/c_d');
    expect(linksAndCode.querySelector('code')?.textContent).toBe('MIMO_TOKEN');
  });

  it('keeps genuine inline and display math working while ignoring currency amounts and shell env vars', () => {
    const nonMathCases = [
      'Costs $10 and $20 today.',
      '香港节点 $5/月，新加坡节点 $10/月。',
      '配置 $MIMO_TOKEN 和 $MIMO_API_KEY 后重启。',
      '导出变量 $MIMO_TOKEN$ 检查。',
      '变量 $MIMO_TOKEN。Vault元数据确认。结果$',
    ];

    for (const text of nonMathCases) {
      const { container } = render(<MarkdownContent content={text} />);
      expect(container.querySelector('.katex'), `unexpected .katex for ${text}`).toBeNull();
      expect(container.querySelector('em')).toBeNull();
      cleanup();
    }

    const mathCases = [
      'Inline math $x^2 + y^2 = z^2$',
      'Subscript math $a_i + b_j$',
      'CJK command $\\text{速度} = v$',
      '$$E = mc^2$$',
    ];

    for (const text of mathCases) {
      const { container } = render(<MarkdownContent content={text} />);
      expect(container.querySelector('.katex'), `expected .katex for ${text}`).not.toBeNull();
      cleanup();
    }

    const { container: mixed } = render(
      <MarkdownContent content="请配置 $MIMO_TOKEN，参考公式 $x^2 + y^2 = z^2$。" />,
    );
    expect(mixed.querySelectorAll('.katex')).toHaveLength(1);
    expect(mixed.textContent).toContain('$MIMO_TOKEN');
  });

  it('keeps intraword underscores intact in sidebar/preview rich-text parsers', () => {
    const plainIdentifiers = [
      'MIMO_TOKEN',
      'envVarNameMIMO_TOKEN',
      'A_B',
      'foo_bar',
      'a_b_c',
      'a__b__c',
      'foo__bar_baz',
      '中文_foo_中文',
      '中文__foo__中文',
    ];

    for (const text of plainIdentifiers) {
      expect(normalizeInlineRichPreview(text)).toBe(text);
      expect(parseInlineRichSegments(text)).toEqual([{ kind: 'text', text }]);
    }

    expect(parseInlineRichSegments('_斜体_ 和 __粗体__ 和 __x__ 和 _foo_bar_')).toEqual([
      { kind: 'italic', text: '斜体' },
      { kind: 'text', text: ' 和 ' },
      { kind: 'bold', text: '粗体' },
      { kind: 'text', text: ' 和 ' },
      { kind: 'bold', text: 'x' },
      { kind: 'text', text: ' 和 ' },
      { kind: 'italic', text: 'foo_bar' },
    ]);

    expect(stripMarkdownForPreview('MIMO_TOKEN a__b__c **粗体** _斜体_ __强调__')).toBe(
      'MIMO_TOKEN a__b__c 粗体 斜体 强调',
    );
  });
});
