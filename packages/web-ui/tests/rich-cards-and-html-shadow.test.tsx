import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MarkdownContent } from '../src/components/chat/MarkdownContent';
import { RichDomainCard } from '../src/components/chat/cards/RichDomainCard';
import {
  InteractiveIframePool,
  sanitizeStaticCardHtml,
} from '../src/components/chat/cards/html-card-runtime';

afterEach(() => {
  InteractiveIframePool.clear();
});

describe('Universal Rich Cards, Shadow DOM HTML Card & Oasis Snapshot Pool', () => {
  it('renders Summary, Comparison, Steps, Callout, Bento, and Document cards cleanly', () => {
    const onPreviewDocument = vi.fn();
    render(
      <div>
        <RichDomainCard
          cardType="summary"
          title="Perf Overview"
          data={{
            badge: 'Live',
            tone: 'success',
            metrics: [{ label: 'Frame time', value: '2.4ms', delta: '-45%', trend: 'down' }],
            bullets: ['Native React blocks'],
            tags: ['60fps'],
          }}
        />
        <RichDomainCard
          cardType="comparison"
          title="Render Modes"
          data={{
            options: [
              { name: 'Shadow DOM', recommended: true, pros: ['Zero iframe'] },
              { name: 'Iframe', cons: ['Heavy'] },
            ],
            criteria: [{ key: 'js', label: 'JS Support', values: [false, true] }],
            verdict: 'Use Shadow DOM for static HTML.',
          }}
        />
        <RichDomainCard
          cardType="steps"
          title="Rollout"
          data={{
            steps: [
              { title: 'Protocol', status: 'done' },
              { title: 'Web UI', status: 'active' },
            ],
          }}
        />
        <RichDomainCard
          cardType="callout"
          title="Security Note"
          data={{ tone: 'warning', body: 'Scripts are stripped in static mode.' }}
        />
        <RichDomainCard
          cardType="bento"
          title="Release Bento"
          data={{
            blocks: [
              { type: 'header', title: 'v0.3.14', badge: 'NEW' },
              { type: 'text', content: 'Ready for testing' },
            ],
          }}
        />
        <RichDomainCard
          cardType="document-card"
          title="Architecture PDF"
          data={{
            path: '/agents/main/attachments/arch.pdf',
            fileName: 'arch.pdf',
            pageCount: 4,
            sizeBytes: 42000,
            engine: 'vmprint',
            excerpt: 'Design overview',
            highlights: ['Shadow DOM', 'Oasis snapshots'],
          }}
          onPreviewDocument={onPreviewDocument}
        />
      </div>,
    );

    expect(screen.getByTestId('rich-card-summary')).toBeTruthy();
    expect(screen.getByTestId('rich-card-comparison')).toBeTruthy();
    expect(screen.getByTestId('rich-card-steps')).toBeTruthy();
    expect(screen.getByTestId('rich-card-callout')).toBeTruthy();
    expect(screen.getByTestId('rich-card-bento')).toBeTruthy();
    expect(screen.getByTestId('rich-card-document-card')).toBeTruthy();

    fireEvent.click(screen.getByTestId('document-card-preview-btn'));
    expect(onPreviewDocument).toHaveBeenCalledWith({
      path: '/agents/main/attachments/arch.pdf',
      name: 'arch.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 42000,
    });
  });

  it('sanitizes static HTML against XSS and external network fetches', () => {
    const dirty = [
      '<style>@import url("https://evil.test/x.css"); .a { background: url(https://evil.test/bg.png); color: red; }</style>',
      '<script>window.pwned = true;</script>',
      '<iframe src="https://evil.test"></iframe>',
      '<div onclick="alert(1)" style="background-image:url(https://evil.test/t.png)">Hello</div>',
      '<img src="https://evil.test/pixel.png" onerror="alert(2)">',
      '<a href="javascript:alert(3)">Bad Link</a>',
      '<a href="https://example.com">Good Link</a>',
    ].join('\n');

    const clean = sanitizeStaticCardHtml(dirty);
    expect(clean).not.toMatch(/<script\b/i);
    expect(clean).not.toMatch(/<iframe\b/i);
    expect(clean).not.toMatch(/onclick|onerror/i);
    expect(clean).not.toMatch(/javascript:/i);
    expect(clean).not.toMatch(/@import/i);
    expect(clean).not.toMatch(/evil\.test/i);
    expect(clean).toContain('color: red');
    expect(clean).toContain('https://example.com');
    expect(clean).toContain('rel="noopener noreferrer"');
  });

  it('renders static html-card in Shadow DOM without iframe and enforces LRU cap for interactive cards', () => {
    const { container } = render(
      <div>
        <RichDomainCard
          cardType="html-card"
          cardKey="static-1"
          title="Static Badge"
          data={{ html: '<div class="badge">99.9% Uptime</div><script>evil()</script>', mode: 'static' }}
        />
        <RichDomainCard
          cardType="html-card"
          cardKey="inter-1"
          agentId="main"
          title="Chart 1"
          data={{
            html: '<canvas></canvas><script>1</script>',
            mode: 'interactive',
            previewImageUrl: 'https://example.com/snap1.png',
          }}
        />
        <RichDomainCard
          cardType="html-card"
          cardKey="inter-2"
          agentId="main"
          title="Chart 2"
          data={{
            html: '<canvas></canvas><script>2</script>',
            mode: 'interactive',
            previewImageUrl: 'https://example.com/snap2.png',
          }}
        />
        <RichDomainCard
          cardType="html-card"
          cardKey="inter-3"
          agentId="main"
          title="Chart 3"
          data={{
            html: '<canvas></canvas><script>3</script>',
            mode: 'interactive',
            previewImageUrl: 'https://example.com/snap3.png',
          }}
        />
      </div>,
    );

    const shadowHost = screen.getByTestId('html-card-shadow-host');
    expect(shadowHost.shadowRoot).not.toBeNull();
    expect(shadowHost.shadowRoot!.innerHTML).toContain('99.9% Uptime');
    expect(shadowHost.shadowRoot!.innerHTML).not.toContain('<script');

    // Before clicking, all 3 interactive cards show Oasis snapshot images and 0 iframes exist
    expect(container.querySelectorAll('iframe')).toHaveLength(0);
    expect(screen.getAllByTestId('html-card-snapshot')).toHaveLength(3);

    // Activate 1, 2, then 3 -> LRU cap of 2 evicts card 1 back to snapshot!
    const btns = () => screen.getAllByTestId('html-card-activate-btn');
    fireEvent.click(btns()[0]!); // activates inter-1
    expect(container.querySelectorAll('iframe')).toHaveLength(1);
    fireEvent.click(btns()[0]!); // activates inter-2 (first remaining inactive button)
    expect(container.querySelectorAll('iframe')).toHaveLength(2);
    fireEvent.click(btns()[0]!); // activates inter-3 -> evicts inter-1
    expect(container.querySelectorAll('iframe')).toHaveLength(2);
    expect(InteractiveIframePool.isActive('inter-1')).toBe(false);
    expect(InteractiveIframePool.isActive('inter-2')).toBe(true);
    expect(InteractiveIframePool.isActive('inter-3')).toBe(true);
  });

  it('upgrades [!TIP] blockquotes to callout cards while preserving regular blockquotes', () => {
    const { container } = render(
      <div>
        <MarkdownContent content={'> [!TIP]\n> Fast native cards keep scrolling silky smooth.'} />
        <MarkdownContent content={'> Regular quote text'} />
      </div>,
    );
    const callout = screen.getByTestId('markdown-callout-card');
    expect(callout.getAttribute('data-callout-kind')).toBe('tip');
    expect(callout.textContent).toContain('Fast native cards keep scrolling silky smooth.');
    expect(container.querySelectorAll('blockquote')).toHaveLength(1);
    expect(container.querySelector('blockquote')!.textContent).toContain('Regular quote text');
  });
});
