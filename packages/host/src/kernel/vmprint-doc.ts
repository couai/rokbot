import fs from 'node:fs';
import path from 'node:path';
import {
  OASIS_MAX_PDF_BYTES,
  hasBuiltInOasisRuntime,
  renderOasisHtmlToPdf,
  runOasisAction,
} from './oasis-browser.js';

export type VmprintPreset = 'report' | 'academic' | 'clean';
export type VmprintPageSize = 'A4' | 'LETTER' | 'A5';

export interface VmprintMargins {
  top?: number;
  right?: number;
  bottom?: number;
  left?: number;
}

export interface CompileVmprintPdfParams {
  markdown?: string;
  documentJson?: Record<string, unknown> | string;
  html?: string;
  title?: string;
  preset?: VmprintPreset;
  pageSize?: VmprintPageSize;
  margins?: VmprintMargins;
  outputPath?: string;
}

export interface CompileVmprintPdfResult {
  buffer: Buffer;
  pageCount: number;
  byteLength: number;
  usedCjkFont: string | null;
  engine: 'oasis';
}

const CJK_RE = /[\u3000-\u303f\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]/;

const CANDIDATE_CJK_FONTS: Array<{ path: string; family: string; name: string }> = [
  // Linux (Debian/Ubuntu)
  { path: '/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc', family: 'RokBotCJK', name: 'WenQuanYi Zen Hei' },
  { path: '/usr/share/fonts/truetype/wqy/wqy-microhei.ttc', family: 'RokBotCJK', name: 'WenQuanYi Micro Hei' },
  { path: '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc', family: 'RokBotCJK', name: 'Noto Sans CJK' },
  { path: '/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc', family: 'RokBotCJK', name: 'Noto Sans CJK' },
  { path: '/usr/share/fonts/opentype/noto/NotoSansSC-Regular.otf', family: 'RokBotCJK', name: 'Noto Sans SC' },
  { path: '/usr/share/fonts/truetype/droid/DroidSansFallbackFull.ttf', family: 'RokBotCJK', name: 'Droid Sans Fallback' },
  // macOS
  { path: '/System/Library/Fonts/Supplemental/Arial Unicode.ttf', family: 'RokBotCJK', name: 'Arial Unicode' },
  { path: '/System/Library/Fonts/STHeiti Light.ttc', family: 'RokBotCJK', name: 'STHeiti Light' },
  { path: '/System/Library/Fonts/STHeiti Medium.ttc', family: 'RokBotCJK', name: 'STHeiti Medium' },
  { path: '/Library/Fonts/Arial Unicode.ttf', family: 'RokBotCJK', name: 'Arial Unicode' },
  // Windows
  { path: 'C:\\Windows\\Fonts\\msyh.ttc', family: 'RokBotCJK', name: 'Microsoft YaHei' },
  { path: 'C:\\Windows\\Fonts\\simhei.ttf', family: 'RokBotCJK', name: 'SimHei' },
];

export function discoverCjkFont(): { path: string; family: string; name: string } | null {
  const envPath = process.env.ROKBOT_CJK_FONT_PATH?.trim();
  if (envPath && fs.existsSync(envPath)) {
    return { path: envPath, family: 'RokBotCJK', name: path.basename(envPath) };
  }
  for (const cand of CANDIDATE_CJK_FONTS) {
    if (fs.existsSync(cand.path)) {
      return cand;
    }
  }
  return null;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sanitizeHref(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('#')) return trimmed;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:' || parsed.protocol === 'mailto:') {
      return parsed.href;
    }
  } catch {
    return null;
  }
  return null;
}

function renderInlineMarkdown(text: string): string {
  // Tokenize inline code first so markdown syntax inside backticks is never expanded.
  const codeSpans: string[] = [];
  const withPlaceholders = text.replace(/`([^`\n]+)`/g, (_m, code: string) => {
    const idx = codeSpans.length;
    codeSpans.push(`<code>${escapeHtml(code)}</code>`);
    return `\u0000CODE_${idx}\u0000`;
  });

  let out = escapeHtml(withPlaceholders);

  // Links [label](url)
  out = out.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, label: string, url: string) => {
    const safe = sanitizeHref(url.replace(/&amp;/g, '&'));
    if (!safe) return label;
    return `<a href="${escapeHtml(safe)}">${label}</a>`;
  });
  // Bold + italic
  out = out.replace(/\*\*\*([^*\n]+)\*\*\*/g, '<strong><em>$1</em></strong>');
  out = out.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  out = out.replace(/__([^_\n]+)__/g, '<strong>$1</strong>');
  out = out.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');
  out = out.replace(/\*([^*\n]+)\*/g, '<em>$1</em>');
  out = out.replace(/(^|\s)_([^_\n]+)_(?=\s|$|[.,;:!?])/g, '$1<em>$2</em>');

  return out.replace(/\u0000CODE_(\d+)\u0000/g, (_m, idxStr: string) => codeSpans[Number(idxStr)] ?? '');
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return trimmed.split('|').map((c) => c.trim());
}

function isTableSeparatorLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('-')) return false;
  return /^\|?(\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?$/.test(trimmed);
}

function markdownToHtml(markdown: string): string {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    const trimmed = line.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    // Fenced code block
    const fenceMatch = /^(`{3,}|~{3,})(.*)$/.exec(trimmed);
    if (fenceMatch) {
      const fenceChar = fenceMatch[1]![0]!;
      const fenceLen = fenceMatch[1]!.length;
      const lang = fenceMatch[2]!.trim();
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length) {
        const curTrim = lines[i]!.trim();
        if (curTrim.startsWith(fenceChar.repeat(fenceLen)) && curTrim.replace(new RegExp(`^\\${fenceChar}+`), '').trim() === '') {
          i += 1;
          break;
        }
        codeLines.push(lines[i]!);
        i += 1;
      }
      const cls = lang ? ` class="language-${escapeHtml(lang)}"` : '';
      out.push(`<pre><code${cls}>${escapeHtml(codeLines.join('\n'))}</code></pre>`);
      continue;
    }

    // Horizontal rule
    if (/^(?:---+|\*\*\*+|___+)$/.test(trimmed)) {
      out.push('<hr>');
      i += 1;
      continue;
    }

    // Heading
    const hMatch = /^(#{1,6})\s+(.+?)\s*#*$/.exec(trimmed);
    if (hMatch) {
      const level = hMatch[1]!.length;
      out.push(`<h${level}>${renderInlineMarkdown(hMatch[2]!)}</h${level}>`);
      i += 1;
      continue;
    }

    // GFM table
    if (line.includes('|') && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1]!)) {
      const headerCells = splitTableRow(line);
      const sepCells = splitTableRow(lines[i + 1]!);
      const alignments = sepCells.map((c) => {
        if (c.startsWith(':') && c.endsWith(':')) return 'center';
        if (c.endsWith(':')) return 'right';
        return 'left';
      });
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i]!.trim() && lines[i]!.includes('|')) {
        rows.push(splitTableRow(lines[i]!));
        i += 1;
      }
      const thead = `<thead><tr>${headerCells
        .map((c, idx) => `<th style="text-align:${alignments[idx] ?? 'left'}">${renderInlineMarkdown(c)}</th>`)
        .join('')}</tr></thead>`;
      const tbody = rows.length
        ? `<tbody>${rows
            .map(
              (r) =>
                `<tr>${headerCells
                  .map((_, idx) => `<td style="text-align:${alignments[idx] ?? 'left'}">${renderInlineMarkdown(r[idx] ?? '')}</td>`)
                  .join('')}</tr>`,
            )
            .join('')}</tbody>`
        : '';
      out.push(`<table>${thead}${tbody}</table>`);
      continue;
    }

    // Blockquote
    if (trimmed.startsWith('>')) {
      const qLines: string[] = [];
      while (i < lines.length && lines[i]!.trim().startsWith('>')) {
        qLines.push(lines[i]!.trim().replace(/^>\s?/, ''));
        i += 1;
      }
      out.push(`<blockquote>${markdownToHtml(qLines.join('\n'))}</blockquote>`);
      continue;
    }

    // Unordered list
    if (/^[-*+]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i]!)) {
        items.push(`<li>${renderInlineMarkdown(lines[i]!.replace(/^\s*[-*+]\s+/, ''))}</li>`);
        i += 1;
      }
      out.push(`<ul>${items.join('')}</ul>`);
      continue;
    }

    // Ordered list
    if (/^\d+\.\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i]!)) {
        items.push(`<li>${renderInlineMarkdown(lines[i]!.replace(/^\s*\d+\.\s+/, ''))}</li>`);
        i += 1;
      }
      out.push(`<ol>${items.join('')}</ol>`);
      continue;
    }

    // Paragraph
    const pLines: string[] = [];
    while (i < lines.length) {
      const cur = lines[i]!;
      const curTrim = cur.trim();
      if (
        !curTrim ||
        /^#{1,6}\s+/.test(curTrim) ||
        /^(`{3,}|~{3,})/.test(curTrim) ||
        /^>/.test(curTrim) ||
        /^[-*+]\s+/.test(curTrim) ||
        /^\d+\.\s+/.test(curTrim) ||
        /^(?:---+|\*\*\*+|___+)$/.test(curTrim) ||
        (cur.includes('|') && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1]!))
      ) {
        break;
      }
      pLines.push(curTrim);
      i += 1;
    }
    out.push(`<p>${pLines.map((l) => renderInlineMarkdown(l)).join('<br>')}</p>`);
  }

  return out.join('\n');
}

function extractNodeText(node: unknown): string {
  if (typeof node === 'string') return renderInlineMarkdown(node);
  if (typeof node === 'number' || typeof node === 'boolean') return escapeHtml(String(node));
  if (Array.isArray(node)) return node.map((item) => extractNodeText(item)).join('');
  if (!node || typeof node !== 'object') return '';
  const rec = node as Record<string, unknown>;
  if (typeof rec.text === 'string') {
    let html = escapeHtml(rec.text);
    const style = (rec.style && typeof rec.style === 'object' ? rec.style : rec) as Record<string, unknown>;
    if (style.bold || style.fontWeight === 'bold' || Number(style.fontWeight) >= 600) html = `<strong>${html}</strong>`;
    if (style.italic || style.fontStyle === 'italic') html = `<em>${html}</em>`;
    if (style.code) html = `<code>${html}</code>`;
    return html;
  }
  if (Array.isArray(rec.runs)) return rec.runs.map((r) => extractNodeText(r)).join('');
  if (rec.content !== undefined) return extractNodeText(rec.content);
  if (Array.isArray(rec.children)) return rec.children.map((c) => renderDocumentJsonElement(c)).join('');
  return '';
}

function renderDocumentJsonElement(el: unknown): string {
  if (typeof el === 'string') return `<p>${renderInlineMarkdown(el)}</p>`;
  if (!el || typeof el !== 'object') return '';
  const rec = el as Record<string, unknown>;
  const type = String(rec.type ?? 'paragraph').toLowerCase();

  if (type === 'heading' || /^h[1-6]$/.test(type)) {
    const levelRaw = type.startsWith('h') && type.length === 2 ? Number(type[1]) : Number(rec.level ?? 2);
    const level = Math.min(6, Math.max(1, Number.isFinite(levelRaw) ? levelRaw : 2));
    return `<h${level}>${extractNodeText(rec.content ?? rec.text ?? rec.runs ?? rec.children ?? '')}</h${level}>`;
  }
  if (type === 'list' || type === 'bullet-list' || type === 'ordered-list') {
    const ordered = type === 'ordered-list' || Boolean(rec.ordered);
    const tag = ordered ? 'ol' : 'ul';
    const items = Array.isArray(rec.items) ? rec.items : Array.isArray(rec.children) ? rec.children : [];
    return `<${tag}>${items.map((item) => `<li>${extractNodeText(item)}</li>`).join('')}</${tag}>`;
  }
  if (type === 'table') {
    const headers = Array.isArray(rec.headers) ? rec.headers : Array.isArray(rec.columns) ? rec.columns : [];
    const rows = Array.isArray(rec.rows) ? rec.rows : [];
    const thead = headers.length
      ? `<thead><tr>${headers.map((h) => `<th>${extractNodeText(h)}</th>`).join('')}</tr></thead>`
      : '';
    const tbody = rows.length
      ? `<tbody>${rows
          .map((row) => {
            const cells = Array.isArray(row) ? row : Array.isArray((row as Record<string, unknown>)?.cells) ? ((row as Record<string, unknown>).cells as unknown[]) : [];
            return `<tr>${cells.map((cell) => `<td>${extractNodeText(cell)}</td>`).join('')}</tr>`;
          })
          .join('')}</tbody>`
      : '';
    return `<table>${thead}${tbody}</table>`;
  }
  if (type === 'blockquote' || type === 'quote' || type === 'callout') {
    return `<blockquote>${extractNodeText(rec.content ?? rec.text ?? rec.children ?? '')}</blockquote>`;
  }
  if (type === 'code' || type === 'code-block') {
    const code = typeof rec.content === 'string' ? rec.content : typeof rec.text === 'string' ? rec.text : JSON.stringify(rec.content ?? '');
    return `<pre><code>${escapeHtml(code)}</code></pre>`;
  }
  if (type === 'divider' || type === 'hr' || type === 'rule') {
    return '<hr>';
  }
  if (type === 'page-break') {
    return '<div style="page-break-after:always;break-after:page;"></div>';
  }
  if (type === 'section' || type === 'group' || type === 'box') {
    const titleHtml = typeof rec.title === 'string' && rec.title.trim() ? `<h2>${escapeHtml(rec.title.trim())}</h2>` : '';
    const body = Array.isArray(rec.children)
      ? rec.children.map((c) => renderDocumentJsonElement(c)).join('\n')
      : Array.isArray(rec.elements)
        ? rec.elements.map((c) => renderDocumentJsonElement(c)).join('\n')
        : extractNodeText(rec.content ?? rec.text ?? '');
    return `<section>${titleHtml}${body}</section>`;
  }
  return `<p>${extractNodeText(rec.content ?? rec.text ?? rec.runs ?? rec.children ?? '')}</p>`;
}

function documentJsonToHtml(doc: Record<string, unknown>, title?: string): { bodyHtml: string; columns?: number; headerText?: string } {
  const layout = (doc.layout && typeof doc.layout === 'object' ? doc.layout : {}) as Record<string, unknown>;
  const rawCols = Number(layout.columns);
  const columns = Number.isFinite(rawCols) && rawCols >= 2 && rawCols <= 4 ? Math.floor(rawCols) : undefined;
  const headerObj = doc.header && typeof doc.header === 'object' ? (doc.header as Record<string, unknown>) : undefined;
  const headerText = typeof headerObj?.text === 'string' ? headerObj.text.trim() : undefined;

  const elements = Array.isArray(doc.elements)
    ? doc.elements
    : Array.isArray(doc.content)
      ? doc.content
      : [];

  const parts: string[] = [];
  if (title && !elements.some((el) => el && typeof el === 'object' && String((el as Record<string, unknown>).type ?? '').toLowerCase() === 'heading')) {
    parts.push(`<h1>${escapeHtml(title)}</h1>`);
  }
  if (typeof doc.content === 'string') {
    parts.push(markdownToHtml(doc.content));
  } else {
    for (const el of elements) {
      parts.push(renderDocumentJsonElement(el));
    }
  }
  return { bodyHtml: parts.join('\n'), columns, headerText };
}

function buildPrintDocumentHtml(
  bodyHtml: string,
  opts: { preset: VmprintPreset; title?: string; columns?: number; headerText?: string },
): string {
  const { preset, title, columns, headerText } = opts;
  const isAcademic = preset === 'academic';
  const isClean = preset === 'clean';
  const fontFamily = isAcademic
    ? '"Songti SC", "STSong", "Noto Serif SC", "Noto Sans SC", "PingFang SC", "Hiragino Sans GB", "WenQuanYi Zen Hei", "Microsoft YaHei", Georgia, serif'
    : '"PingFang SC", "Hiragino Sans GB", "Noto Sans SC", "WenQuanYi Zen Hei", "Microsoft YaHei", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
  const fontSize = isClean ? '10pt' : '10.5pt';
  const lineHeight = isClean ? '1.45' : isAcademic ? '1.6' : '1.5';
  const h1Size = isClean ? '18pt' : isAcademic ? '19pt' : '20pt';
  const h2Size = isClean ? '13pt' : '14pt';
  const h2Color = isAcademic ? '#111827' : isClean ? '#374151' : '#1d4ed8';
  const columnsCss = columns ? `column-count:${columns};column-gap:22pt;` : '';
  const headerHtml = headerText
    ? `<div style="font-size:8.5pt;color:#64748b;border-bottom:0.5pt solid #e2e8f0;padding-bottom:6pt;margin-bottom:14pt;">${escapeHtml(headerText)}</div>`
    : '';

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>${escapeHtml(title ?? 'Document')}</title>
<style>
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    background: #ffffff;
    color: #1f2937;
    font-family: ${fontFamily};
    font-size: ${fontSize};
    line-height: ${lineHeight};
    -webkit-font-smoothing: antialiased;
  }
  main { ${columnsCss} }
  h1, h2, h3, h4, h5, h6 {
    margin-top: 14pt;
    margin-bottom: 6pt;
    line-height: 1.3;
    break-after: avoid;
    page-break-after: avoid;
    color: #111827;
  }
  h1 {
    margin-top: 0;
    margin-bottom: 12pt;
    font-size: ${h1Size};
    font-weight: 700;
    ${preset === 'report' ? 'border-bottom: 1.5pt solid #e2e8f0; padding-bottom: 6pt;' : ''}
  }
  h2 {
    font-size: ${h2Size};
    font-weight: 700;
    color: ${h2Color};
    margin-top: 16pt;
    margin-bottom: 8pt;
  }
  h3 { font-size: 11.5pt; font-weight: 700; color: #1f2937; }
  p { margin: 0 0 8pt 0; }
  ul, ol { margin: 4pt 0 10pt 0; padding-left: 18pt; }
  li { margin-bottom: 3pt; }
  blockquote {
    margin: 8pt 0 10pt 0;
    padding: 6pt 12pt;
    border-left: 3pt solid ${isAcademic ? '#64748b' : '#2563eb'};
    background: #f8fafc;
    color: #334155;
  }
  blockquote p:last-child { margin-bottom: 0; }
  pre {
    margin: 8pt 0 10pt 0;
    padding: 8pt 10pt;
    background: #f1f5f9;
    border: 0.5pt solid #cbd5e1;
    border-radius: 4pt;
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 8.8pt;
    line-height: 1.45;
    white-space: pre-wrap;
    word-break: break-word;
    break-inside: avoid;
  }
  code {
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 0.9em;
    background: #f1f5f9;
    padding: 1pt 3pt;
    border-radius: 2pt;
  }
  pre code { background: transparent; padding: 0; }
  table {
    width: 100%;
    border-collapse: collapse;
    margin: 10pt 0 12pt 0;
    font-size: 9.5pt;
    break-inside: avoid;
  }
  th, td {
    border: 0.5pt solid #cbd5e1;
    padding: 5pt 7pt;
    text-align: left;
    vertical-align: top;
  }
  th { background: #f1f5f9; font-weight: 700; color: #0f172a; }
  hr { border: 0; border-top: 0.75pt solid #cbd5e1; margin: 12pt 0; }
  a { color: #2563eb; text-decoration: none; }
</style>
</head>
<body>
${headerHtml}<main>${bodyHtml}</main>
</body>
</html>`;
}

function defaultMarginsForPreset(preset: VmprintPreset): Required<VmprintMargins> {
  if (preset === 'academic') return { top: 64, right: 60, bottom: 64, left: 60 };
  if (preset === 'clean') return { top: 48, right: 48, bottom: 48, left: 48 };
  return { top: 54, right: 50, bottom: 54, left: 50 };
}

function countPdfPages(buf: Buffer): number {
  const latin = buf.toString('latin1');
  const pageMatches = latin.match(/\/Type\s*\/Page\b(?!s)/g);
  if (pageMatches && pageMatches.length > 0) return pageMatches.length;
  const countMatches = [...latin.matchAll(/\/Count\s+(\d+)/g)].map((m) => Number(m[1])).filter((n) => Number.isFinite(n) && n > 0);
  if (countMatches.length > 0) return Math.max(...countMatches);
  return buf.subarray(0, 5).toString('ascii') === '%PDF-' ? 1 : 0;
}

/**
 * Compiles Markdown, structured document JSON, or raw HTML into a publication-grade
 * vector PDF using Oasis's built-in VMPrint layout engine (no separate `@vmprint/*`
 * dependencies required).
 */
export async function compileVmprintPdf(params: CompileVmprintPdfParams): Promise<CompileVmprintPdfResult> {
  const hasHtml = typeof params.html === 'string' && params.html.trim().length > 0;
  const hasJson = params.documentJson !== undefined && params.documentJson !== null && String(params.documentJson).trim() !== '';
  const hasMarkdown = typeof params.markdown === 'string' && params.markdown.trim().length > 0;
  if (!hasHtml && !hasJson && !hasMarkdown) {
    throw new Error('Either markdown, html, or documentJson is required for render_pdf');
  }

  const preset: VmprintPreset = params.preset ?? 'report';
  const pageSize: VmprintPageSize = params.pageSize ?? 'A4';
  const defaults = defaultMarginsForPreset(preset);
  const margins: Required<VmprintMargins> = {
    top: params.margins?.top ?? defaults.top,
    right: params.margins?.right ?? defaults.right,
    bottom: params.margins?.bottom ?? defaults.bottom,
    left: params.margins?.left ?? defaults.left,
  };

  let rawTextSample = params.title ?? '';
  let fullHtml: string;

  if (hasHtml) {
    const trimmed = params.html!.trim();
    rawTextSample += trimmed;
    const isCompleteDoc = /^<!doctype\b/i.test(trimmed) || /^<html\b/i.test(trimmed);
    fullHtml = isCompleteDoc
      ? trimmed
      : buildPrintDocumentHtml(trimmed, { preset, title: params.title });
  } else if (hasJson) {
    const parsedJson =
      typeof params.documentJson === 'string'
        ? (JSON.parse(params.documentJson) as Record<string, unknown>)
        : params.documentJson!;
    rawTextSample += JSON.stringify(parsedJson);
    const { bodyHtml, columns, headerText } = documentJsonToHtml(parsedJson, params.title);
    fullHtml = buildPrintDocumentHtml(bodyHtml, { preset, title: params.title, columns, headerText });
  } else {
    let md = params.markdown!.trim();
    if (params.title && !md.startsWith('# ')) {
      md = `# ${params.title.trim()}\n\n${md}`;
    }
    rawTextSample += md;
    fullHtml = buildPrintDocumentHtml(markdownToHtml(md), { preset, title: params.title });
  }

  const needsCjk = CJK_RE.test(rawTextSample);
  const localCjk = needsCjk ? discoverCjkFont() : null;
  const usedCjkFont = needsCjk ? (localCjk?.name ?? 'system-cjk-fallback') : null;

  const localDisabled = process.env.ROKBOT_OASIS_LOCAL === '0' || process.env.ROKBOT_OASIS_DISABLED === '1';
  const bridgeUrl = (process.env.ROKBOT_OASIS_URL ?? '').trim();

  let buffer: Buffer;
  if (!localDisabled && hasBuiltInOasisRuntime()) {
    buffer = await renderOasisHtmlToPdf({
      html: fullHtml,
      format: pageSize,
      landscape: false,
      margins,
      layoutMode: 'paged',
      shrinkToFit: true,
      wrapScrollableCodeBlocks: true,
      printBackground: true,
      ...(params.title ? { title: params.title } : {}),
    });
  } else if (bridgeUrl) {
    const res = await runOasisAction('render-pdf', 'print', {
      html: fullHtml,
      format: pageSize,
      landscape: false,
      margins,
      layoutMode: 'paged',
      shrinkToFit: true,
      ...(params.title ? { title: params.title } : {}),
    });
    if (res.isError || typeof res.output.pdfBase64 !== 'string') {
      throw new Error(String(res.output.error ?? 'Oasis bridge failed to render PDF'));
    }
    const maxChars = Math.ceil((OASIS_MAX_PDF_BYTES * 4) / 3) + 4;
    if (res.output.pdfBase64.length > maxChars) {
      throw new Error(`Oasis PDF payload exceeds maximum size (${OASIS_MAX_PDF_BYTES} bytes)`);
    }
    buffer = Buffer.from(res.output.pdfBase64, 'base64');
    if (buffer.length === 0 || buffer.length > OASIS_MAX_PDF_BYTES) {
      throw new Error(
        buffer.length === 0
          ? 'Oasis returned empty PDF payload'
          : `Oasis PDF payload exceeds maximum size (${buffer.length} bytes > ${OASIS_MAX_PDF_BYTES} bytes)`,
      );
    }
  } else {
    throw new Error(
      'Built-in Oasis runtime is unavailable on this platform and ROKBOT_OASIS_URL is not configured.',
    );
  }

  const pageCount = countPdfPages(buffer);
  if (params.outputPath) {
    await fs.promises.mkdir(path.dirname(params.outputPath), { recursive: true });
    await fs.promises.writeFile(params.outputPath, buffer);
  }

  return {
    buffer,
    pageCount,
    byteLength: buffer.length,
    usedCjkFont,
    engine: 'oasis',
  };
}
