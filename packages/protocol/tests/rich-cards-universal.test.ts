import { describe, expect, it } from 'vitest';
import {
  BentoCardDataSchema,
  CalloutCardDataSchema,
  ComparisonCardDataSchema,
  DocumentCardDataSchema,
  HtmlCardDataSchema,
  McpAppCardDataSchema,
  RenderCardPayloadSchema,
  RichCardKindSchema,
  StepsCardDataSchema,
  SummaryCardDataSchema,
} from '../src/index.js';

describe('Universal Rich Card & HTML/Document Schemas', () => {
  it('validates all new RichCardKind enum values', () => {
    for (const kind of ['summary', 'comparison', 'steps', 'callout', 'bento', 'html-card', 'document-card']) {
      expect(RichCardKindSchema.parse(kind)).toBe(kind);
    }
  });

  it('validates SummaryCardDataSchema and RenderCardPayloadSchema', () => {
    const data = SummaryCardDataSchema.parse({
      badge: 'Q4',
      tone: 'success',
      headline: 'Latency dropped 45%',
      body: 'Zero-browser card rendering kept scroll frame times under 4ms.',
      metrics: [
        { label: 'P95 Render', value: '2.1ms', delta: '-45%', trend: 'down' },
        { label: 'FPS', value: 60, trend: 'up' },
      ],
      bullets: ['Shadow DOM for static HTML', { label: 'Snapshot', text: 'Oasis PNG preview fallback' }],
      facts: [{ label: 'Engine', value: 'VMPrint' }],
      tags: ['perf', 'ui'],
      footer: 'Measured on macOS arm64',
      actions: [{ label: 'View details', url: 'https://example.com', style: 'primary' }],
    });
    expect(data.metrics).toHaveLength(2);
    const payload = RenderCardPayloadSchema.parse({
      cardType: 'summary',
      title: 'Perf Summary',
      data,
    });
    expect(payload.cardType).toBe('summary');
  });

  it('validates ComparisonCardDataSchema', () => {
    const parsed = ComparisonCardDataSchema.parse({
      options: [
        { name: 'Native Cards', badge: 'Fast', recommended: true, price: '0ms', pros: ['60fps', 'Streaming'], cons: ['Fixed blocks'] },
        { name: 'Inline iframe', price: '18ms', pros: ['Free HTML'], cons: ['Heavy memory'] },
      ],
      criteria: [
        { key: 'fps', label: '60fps scroll', values: [true, false] },
        { key: 'theme', label: 'Theme sync', values: { 'Native Cards': 'Auto', 'Inline iframe': 'Manual' } },
      ],
      verdict: 'Use native blocks as default and Shadow DOM / Oasis snapshot for HTML cards.',
    });
    expect(parsed.options).toHaveLength(2);
    expect(parsed.criteria).toHaveLength(2);
  });

  it('validates StepsCardDataSchema', () => {
    const parsed = StepsCardDataSchema.parse({
      progressPct: 66,
      currentStep: 2,
      totalSteps: 3,
      steps: [
        { title: 'Protocol schemas', status: 'done', duration: '12s' },
        { title: 'Host Oasis snapshot', status: 'active', meta: 'in progress' },
        { title: 'Cross-platform views', status: 'pending' },
      ],
      footer: '2 of 3 nearly complete',
    });
    expect(parsed.steps).toHaveLength(3);
  });

  it('validates CalloutCardDataSchema', () => {
    const parsed = CalloutCardDataSchema.parse({
      tone: 'warning',
      badge: 'Security',
      body: 'Static HTML cards strip scripts and external network URLs.',
      facts: [{ label: 'CSP', value: 'Strict' }],
      tags: ['shadow-dom'],
      actionLabel: 'Learn more',
      actionUrl: 'https://example.com/security',
    });
    expect(parsed.tone).toBe('warning');
  });

  it('validates BentoCardDataSchema with all block types', () => {
    const parsed = BentoCardDataSchema.parse({
      blocks: [
        { type: 'header', title: 'Release Status', subtitle: 'v0.3.14', badge: 'LIVE', tone: 'info' },
        { type: 'metrics', items: [{ label: 'Tests', value: '128/128', trend: 'up' }] },
        { type: 'kv', items: [{ label: 'Host', value: 'Healthy' }] },
        { type: 'list', ordered: true, items: ['Build protocol', { label: 'Deploy', text: 'Verify R2' }] },
        { type: 'callout', tone: 'tip', title: 'Heads up', body: 'Cache warm.' },
        { type: 'steps', items: [{ title: 'Publish', status: 'done' }] },
        { type: 'tags', items: ['ios', 'android', 'web'] },
        { type: 'text', content: 'All systems nominal.', muted: true },
        { type: 'divider' },
        { type: 'actions', items: [{ label: 'Ask follow-up', prompt: 'Summarize diff' }] },
      ],
    });
    expect(parsed.blocks).toHaveLength(10);
  });

  it('validates HtmlCardDataSchema and extended McpAppCardDataSchema', () => {
    const htmlCard = HtmlCardDataSchema.parse({
      title: 'Metric Widget',
      html: '<div class="card">Hello</div>',
      mode: 'interactive',
      interactive: true,
      previewImagePath: '/tmp/preview.png',
      previewWidth: 800,
      previewHeight: 560,
      snapshotEngine: 'oasis',
    });
    expect(htmlCard.mode).toBe('interactive');

    const mcp = McpAppCardDataSchema.parse({
      title: 'SQL Explorer',
      html: '<script>1+1</script>',
      mode: 'interactive',
      interactive: true,
      previewImagePath: '/tmp/mcp-preview.png',
      snapshotEngine: 'oasis',
    });
    expect(mcp.snapshotEngine).toBe('oasis');
  });

  it('validates DocumentCardDataSchema', () => {
    const doc = DocumentCardDataSchema.parse({
      path: '/agents/main/attachments/report.pdf',
      fileName: 'report.pdf',
      mimeType: 'application/pdf',
      pageCount: 6,
      sizeBytes: 124500,
      preset: 'report',
      pageSize: 'A4',
      engine: 'vmprint',
      usedCjkFont: 'Noto Sans SC',
      excerpt: 'Quarterly engineering metrics summary.',
      highlights: ['Latency down 45%', 'Memory flat'],
    });
    expect(doc.engine).toBe('vmprint');
    expect(doc.highlights).toHaveLength(2);
  });
});
