import path from 'node:path';
import zlib from 'node:zlib';
import { parseZipBuffer } from './zip.js';

/**
 * Cleanroom Office & PDF document text extraction utilities:
 * - `.docx`: `word/document.xml` (+ headers/footnotes) paragraph extraction
 * - `.xlsx`: `xl/sharedStrings.xml` + `xl/worksheets/sheet*.xml` tabular extraction
 * - `.pptx`: `ppt/slides/slide*.xml` slide-ordered text extraction
 * - `.pdf`: Uncompressed & FlateDecode text stream / BT..ET operator extraction
 */

function decodeXmlEntities(xmlText: string): string {
  return xmlText
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(parseInt(dec, 10)));
}

function extractXmlTagRuns(xml: string, paragraphTagRegex: RegExp, textTagRegex: RegExp): string {
  const paragraphs: string[] = [];
  const pMatches = xml.match(paragraphTagRegex);
  const blocks = pMatches ?? [xml];
  for (const block of blocks) {
    const tokens: string[] = [];
    let m: RegExpExecArray | null;
    const re = new RegExp(textTagRegex.source, 'g');
    while ((m = re.exec(block)) !== null) {
      tokens.push(decodeXmlEntities(m[1] ?? ''));
    }
    const line = tokens.join('').trim();
    if (line) paragraphs.push(line);
  }
  return paragraphs.join('\n');
}

export function extractDocxText(buf: Buffer): string {
  const entries = parseZipBuffer(buf);
  const docParts = entries
    .filter((e) => /^word\/(document|header\d+|footer\d+|footnotes)\.xml$/i.test(e.name))
    .sort((a, b) => (a.name === 'word/document.xml' ? -1 : b.name === 'word/document.xml' ? 1 : a.name.localeCompare(b.name)));
  const out: string[] = [];
  for (const part of docParts) {
    const xml = part.readBuffer().toString('utf8');
    const normalized = xml.replace(/<w:tab\b[^>]*\/>/g, '\t').replace(/<w:br\b[^>]*\/>/g, '\n');
    const txt = extractXmlTagRuns(normalized, /<w:p\b[\s\S]*?<\/w:p>/g, /<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g);
    if (txt) out.push(txt);
  }
  return out.join('\n\n');
}

export function extractXlsxText(buf: Buffer): string {
  const entries = parseZipBuffer(buf);
  const sstEntry = entries.find((e) => e.name === 'xl/sharedStrings.xml');
  const sharedStrings: string[] = [];
  if (sstEntry) {
    const sstXml = sstEntry.readBuffer().toString('utf8');
    const siMatches = sstXml.match(/<si\b[\s\S]*?<\/si>/g) ?? [];
    for (const si of siMatches) {
      const parts: string[] = [];
      const reT = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
      let m: RegExpExecArray | null;
      while ((m = reT.exec(si)) !== null) {
        parts.push(decodeXmlEntities(m[1] ?? ''));
      }
      sharedStrings.push(parts.join(''));
    }
  }

  const sheetEntries = entries
    .filter((e) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(e.name))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  const sheetsOut: string[] = [];

  for (const sheet of sheetEntries) {
    const xml = sheet.readBuffer().toString('utf8');
    const rows = xml.match(/<row\b[\s\S]*?<\/row>/g) ?? [];
    const lines: string[] = [`# ${path.basename(sheet.name, '.xml')}`];
    for (const rowXml of rows) {
      const cells: string[] = [];
      const reCell = /<c\b([^>]*)>([\s\S]*?)<\/c>/g;
      let cm: RegExpExecArray | null;
      while ((cm = reCell.exec(rowXml)) !== null) {
        const attrs = cm[1] ?? '';
        const body = cm[2] ?? '';
        const tAttr = /\bt="([^"]+)"/.exec(attrs)?.[1];
        if (tAttr === 'inlineStr') {
          const isMatch = /<t\b[^>]*>([\s\S]*?)<\/t>/.exec(body);
          cells.push(isMatch ? decodeXmlEntities(isMatch[1]!) : '');
        } else {
          const valMatch = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(body);
          const rawVal = valMatch ? decodeXmlEntities(valMatch[1]!) : '';
          if (tAttr === 's') {
            const idx = Number(rawVal);
            cells.push(Number.isInteger(idx) && sharedStrings[idx] !== undefined ? sharedStrings[idx]! : rawVal);
          } else {
            cells.push(rawVal);
          }
        }
      }
      if (cells.some((c) => c.length > 0)) {
        lines.push(cells.join('\t'));
      }
    }
    if (lines.length > 1) sheetsOut.push(lines.join('\n'));
  }

  return sheetsOut.join('\n\n');
}

export function extractPptxText(buf: Buffer): string {
  const entries = parseZipBuffer(buf);
  const slides = entries
    .filter((e) => /^ppt\/slides\/slide\d+\.xml$/i.test(e.name))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  const out: string[] = [];
  for (let i = 0; i < slides.length; i++) {
    const xml = slides[i]!.readBuffer().toString('utf8');
    const txt = extractXmlTagRuns(xml, /<a:p\b[\s\S]*?<\/a:p>/g, /<a:t\b[^>]*>([\s\S]*?)<\/a:t>/g);
    if (txt) {
      out.push(`## Slide ${i + 1}\n${txt}`);
    }
  }
  return out.join('\n\n');
}

function unescapePdfLiteral(s: string): string {
  return s
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '\r')
    .replace(/\\t/g, '\t')
    .replace(/\\([()\\])/g, '$1')
    .replace(/\\([0-7]{1,3})/g, (_, oct: string) => String.fromCharCode(parseInt(oct, 8)));
}

function collectPdfTextOperators(content: string, out: string[]): void {
  // Match literal string operands passed to Tj / TJ operators
  const tjRe = /\(([^()\\]*(?:\\.[^()\\]*)*)\)\s*Tj/g;
  let m: RegExpExecArray | null;
  while ((m = tjRe.exec(content)) !== null) {
    const t = unescapePdfLiteral(m[1] ?? '').trim();
    if (t) out.push(t);
  }
  const tjArrRe = /\[([^\]]+)\]\s*TJ/g;
  while ((m = tjArrRe.exec(content)) !== null) {
    const inner = m[1] ?? '';
    const pieces: string[] = [];
    const litRe = /\(([^()\\]*(?:\\.[^()\\]*)*)\)/g;
    let lm: RegExpExecArray | null;
    while ((lm = litRe.exec(inner)) !== null) {
      pieces.push(unescapePdfLiteral(lm[1] ?? ''));
    }
    const joined = pieces.join('').trim();
    if (joined) out.push(joined);
  }
}

export function extractPdfText(buf: Buffer): string {
  const latin = buf.toString('latin1');
  const snippets: string[] = [];

  // 1) Try decompressing FlateDecode object streams
  const streamRe = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  let sm: RegExpExecArray | null;
  while ((sm = streamRe.exec(latin)) !== null) {
    const rawSlice = Buffer.from(sm[1] ?? '', 'latin1');
    try {
      const inflated = zlib.inflateSync(rawSlice, { maxOutputLength: 16 * 1024 * 1024 }).toString('latin1');
      collectPdfTextOperators(inflated, snippets);
    } catch {
      collectPdfTextOperators(sm[1] ?? '', snippets);
    }
  }

  // 2) Also scan uncompressed top-level BT..ET blocks if none found
  if (snippets.length === 0) {
    collectPdfTextOperators(latin, snippets);
  }
  return snippets.join('\n').trim();
}

export function isRichDocumentExtension(extOrFilename: string): boolean {
  const ext = extOrFilename.includes('.') ? path.extname(extOrFilename).toLowerCase() : `.${extOrFilename.toLowerCase()}`;
  return ext === '.docx' || ext === '.xlsx' || ext === '.pptx' || ext === '.pdf';
}

export function extractDocumentText(buf: Buffer, filenameOrMime: string): { kind: 'text' | 'empty'; text: string; truncated: boolean } | null {
  const lower = filenameOrMime.toLowerCase();
  let text = '';
  try {
    if (lower.endsWith('.docx') || lower.includes('wordprocessingml')) {
      text = extractDocxText(buf);
    } else if (lower.endsWith('.xlsx') || lower.includes('spreadsheetml')) {
      text = extractXlsxText(buf);
    } else if (lower.endsWith('.pptx') || lower.includes('presentationml')) {
      text = extractPptxText(buf);
    } else if (lower.endsWith('.pdf') || lower === 'application/pdf') {
      text = extractPdfText(buf);
    } else {
      return null;
    }
  } catch {
    return { kind: 'empty', text: '', truncated: false };
  }
  const maxChars = 128 * 1024;
  const truncated = text.length > maxChars;
  return {
    kind: text.trim().length > 0 ? 'text' : 'empty',
    text: truncated ? text.slice(0, maxChars) : text,
    truncated,
  };
}
