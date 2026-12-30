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
  return xmlText.replace(/&(lt|gt|amp|quot|apos|#x[0-9a-fA-F]+|#\d+);/g, (m, entity: string) => {
    if (entity === 'lt') return '<';
    if (entity === 'gt') return '>';
    if (entity === 'amp') return '&';
    if (entity === 'quot') return '"';
    if (entity === 'apos') return "'";
    const cp = entity.startsWith('#x')
      ? parseInt(entity.slice(2), 16)
      : parseInt(entity.slice(1), 10);
    if (Number.isSafeInteger(cp) && cp >= 1 && cp <= 0x10ffff) {
      return String.fromCodePoint(cp);
    }
    return m;
  });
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
      if (m[1] !== undefined) tokens.push(decodeXmlEntities(m[1]));
    }
    const line = tokens.join('').trim();
    if (line) paragraphs.push(line);
  }
  return paragraphs.join('\n');
}

export function extractDocxText(buf: Buffer): string {
  const entries = parseZipBuffer(buf);
  const docParts = entries
    .filter((e) => /^word\/(document|header\d+|footer\d+|footnotes|endnotes|comments)\.xml$/i.test(e.name))
    .sort((a, b) => (a.name === 'word/document.xml' ? -1 : b.name === 'word/document.xml' ? 1 : a.name.localeCompare(b.name)));
  const out: string[] = [];
  for (const part of docParts) {
    const xml = part.readBuffer().toString('utf8');
    const normalized = xml
      .replace(/<w:tab\b[^>]*\/>/g, '<w:t>\t</w:t>')
      .replace(/<w:br\b[^>]*\/>/g, '<w:t>\n</w:t>');
    const txt = extractXmlTagRuns(
      normalized,
      /<w:p\b[^>]*?(?:\/>|>[\s\S]*?<\/w:p>)/g,
      /<w:t\b[^>]*?(?:\/>|>([\s\S]*?)<\/w:t>)/g,
    );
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
      for (const m of si.matchAll(/<t\b[^>]*?(?:\/>|>([\s\S]*?)<\/t>)/g)) {
        if (m[1] !== undefined) parts.push(decodeXmlEntities(m[1]));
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
      const reCell = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
      let cm: RegExpExecArray | null;
      while ((cm = reCell.exec(rowXml)) !== null) {
        const attrs = cm[1] ?? '';
        const body = cm[2] ?? '';
        if (!body) {
          cells.push('');
          continue;
        }
        const tAttr = /\bt="([^"]+)"/.exec(attrs)?.[1];
        if (tAttr === 'inlineStr') {
          const parts: string[] = [];
          for (const tm of body.matchAll(/<t\b[^>]*?(?:\/>|>([\s\S]*?)<\/t>)/g)) {
            if (tm[1] !== undefined) parts.push(decodeXmlEntities(tm[1]));
          }
          cells.push(parts.join(''));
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
  const entryByName = new Map(entries.map((e) => [e.name, e]));
  const slides = entries
    .filter((e) => /^ppt\/slides\/slide\d+\.xml$/i.test(e.name))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  const notesEntries = entries
    .filter((e) => /^ppt\/notesSlides\/notesSlide\d+\.xml$/i.test(e.name))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  const extractSlideParagraphs = (xml: string) =>
    extractXmlTagRuns(
      xml.replace(/<a:br\b[^>]*\/>/g, '<a:t>\n</a:t>'),
      /<a:p\b[^>]*?(?:\/>|>[\s\S]*?<\/a:p>)/g,
      /<a:t\b[^>]*?(?:\/>|>([\s\S]*?)<\/a:t>)/g,
    );
  const consumedNotes = new Set<string>();
  const out: string[] = [];
  for (let i = 0; i < slides.length; i++) {
    const slideEntry = slides[i]!;
    const xml = slideEntry.readBuffer().toString('utf8');
    const txt = extractSlideParagraphs(xml);
    let notesTxt = '';
    const relsName = `ppt/slides/_rels/${path.basename(slideEntry.name)}.rels`;
    const relsEntry = entryByName.get(relsName);
    if (relsEntry) {
      const relsXml = relsEntry.readBuffer().toString('utf8');
      const mNote = /Target="([^"]*notesSlides\/notesSlide\d+\.xml)"/i.exec(relsXml);
      if (mNote?.[1]) {
        const target = mNote[1];
        const notePath = target.startsWith('/')
          ? path.posix.normalize(target.replace(/^\/+/, ''))
          : path.posix.normalize(path.posix.join('ppt/slides', target));
        const noteEntry = entryByName.get(notePath);
        if (noteEntry) {
          consumedNotes.add(noteEntry.name);
          notesTxt = extractSlideParagraphs(noteEntry.readBuffer().toString('utf8'));
        }
      }
    }
    if (txt || notesTxt) {
      const parts = [`## Slide ${i + 1}`];
      if (txt) parts.push(txt);
      if (notesTxt) parts.push(`[Notes]\n${notesTxt}`);
      out.push(parts.join('\n'));
    }
  }
  const unlinkedNotes: string[] = [];
  for (const noteEntry of notesEntries) {
    if (consumedNotes.has(noteEntry.name)) continue;
    const notesTxt = extractSlideParagraphs(noteEntry.readBuffer().toString('utf8'));
    if (notesTxt) unlinkedNotes.push(notesTxt);
  }
  if (unlinkedNotes.length > 0) {
    out.push(`## Notes\n${unlinkedNotes.join('\n\n')}`);
  }
  return out.join('\n\n');
}

const WIN_ANSI_C1_MAP: Readonly<Record<number, string>> = {
  0x80: '\u20ac',
  0x82: '\u201a',
  0x83: '\u0192',
  0x84: '\u201e',
  0x85: '\u2026',
  0x86: '\u2020',
  0x87: '\u2021',
  0x88: '\u02c6',
  0x89: '\u2030',
  0x8a: '\u0160',
  0x8b: '\u2039',
  0x8c: '\u0152',
  0x8e: '\u017d',
  0x91: '\u2018',
  0x92: '\u2019',
  0x93: '\u201c',
  0x94: '\u201d',
  0x95: '\u2022',
  0x96: '\u2013',
  0x97: '\u2014',
  0x98: '\u02dc',
  0x99: '\u2122',
  0x9a: '\u0161',
  0x9b: '\u203a',
  0x9c: '\u0153',
  0x9e: '\u017e',
  0x9f: '\u0178',
};

function decodeWinAnsiCode(code: number): string {
  return WIN_ANSI_C1_MAP[code] ?? String.fromCharCode(code);
}

function unescapePdfLiteralBytes(s: string): string {
  // Single-pass PDF escape decoding so `\\` followed by digits never re-triggers octal escapes
  return s.replace(/\\(\r\n|\n|\r|[0-7]{1,3}|[\s\S])?/g, (_, esc?: string) => {
    if (!esc || esc === '\r\n' || esc === '\n' || esc === '\r') return '';
    if (esc === 'n') return '\n';
    if (esc === 'r') return '\r';
    if (esc === 't') return '\t';
    if (esc === 'b') return '\b';
    if (esc === 'f') return '\f';
    if (esc === '(' || esc === ')' || esc === '\\') return esc;
    if (/^[0-7]{1,3}$/.test(esc)) return String.fromCharCode(parseInt(esc, 8) & 0xff);
    return esc;
  });
}

function unescapePdfLiteral(s: string): string {
  const unescaped = unescapePdfLiteralBytes(s);
  if (unescaped.length >= 2 && unescaped.charCodeAt(0) === 0xfe && unescaped.charCodeAt(1) === 0xff) {
    let utf16 = '';
    for (let i = 2; i + 1 < unescaped.length; i += 2) {
      const code = (unescaped.charCodeAt(i) << 8) | unescaped.charCodeAt(i + 1);
      if (code !== 0) utf16 += String.fromCharCode(code);
    }
    return utf16;
  }
  return unescaped.replace(/[\x80-\x9f]/g, (ch) => decodeWinAnsiCode(ch.charCodeAt(0)));
}

function decodePdfLiteralText(literal: string, cmap: PdfToUnicodeCMap | null): string {
  if (!cmap) return unescapePdfLiteral(literal);
  const rawBytes = unescapePdfLiteralBytes(literal);
  let hex = '';
  for (let i = 0; i < rawBytes.length; i++) {
    hex += (rawBytes.charCodeAt(i) & 0xff).toString(16).padStart(2, '0').toUpperCase();
  }
  return decodePdfHexString(hex, cmap);
}

export const BOX_VISION_IMAGE_EXTENSIONS: ReadonlySet<string> = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
]);

export function normalizeExtensionInput(extOrFilename: string): string {
  const lower = extOrFilename.trim().toLowerCase();
  if (!lower) return '';
  if (lower.startsWith('.') && !lower.includes('/', 1) && !lower.includes('\\', 1) && !lower.slice(1).includes('.')) {
    return lower;
  }
  return lower.includes('.') ? path.extname(lower) : `.${lower}`;
}

export function isBoxVisionImageExtension(extOrFilename: string): boolean {
  return BOX_VISION_IMAGE_EXTENSIONS.has(normalizeExtensionInput(extOrFilename));
}

function hasInvalidExtractedControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 0 || code === 0xfffd) return true;
    if ((code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

function isPrintableExtractedText(text: string): boolean {
  if (!text || hasInvalidExtractedControlChars(text)) return false;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) > 0x20) return true;
  }
  return false;
}

type PdfContentSegment =
  | { kind: 'bt'; block: string; closed: boolean }
  | { kind: 'do'; name: string };

function decodePdfName(rawName: string): string {
  return rawName.includes('#')
    ? rawName.replace(/#([0-9a-fA-F]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
    : rawName;
}

function decodePdfNameNonDelim(rawName: string): string {
  return rawName.includes('#')
    ? rawName.replace(/#([0-9a-fA-F]{2})/g, (m, hex: string) => {
        const code = parseInt(hex, 16);
        if (code <= 0x20 || code === 0x23 /* # */ || code === 0x28 || code === 0x29 || code === 0x3c || code === 0x3e || code === 0x5b || code === 0x5d || code === 0x7b || code === 0x7d || code === 0x2f || code === 0x25) {
          return m;
        }
        return String.fromCharCode(code);
      })
    : rawName;
}

function stripPdfCommentsAndStrings(src: string, stripStrings = false): string {
  let base = src;
  if (src.includes('%') || (stripStrings && src.includes('('))) {
    let out = '';
    let lastCopy = 0;
    let parenDepth = 0;
    for (let i = 0; i < src.length; i++) {
      const c = src.charCodeAt(i);
      if (c === 0x5c /* \ */ && parenDepth > 0) {
        i++;
        continue;
      }
      if (c === 0x28 /* ( */) {
        if (parenDepth === 0 && stripStrings) {
          out += src.slice(lastCopy, i);
        }
        parenDepth++;
        continue;
      }
      if (c === 0x29 /* ) */ && parenDepth > 0) {
        parenDepth--;
        if (parenDepth === 0 && stripStrings) {
          out += ' ';
          lastCopy = i + 1;
        }
        continue;
      }
      if (parenDepth === 0 && c === 0x25 /* % */) {
        out += src.slice(lastCopy, i);
        while (i < src.length && src.charCodeAt(i) !== 0x0a && src.charCodeAt(i) !== 0x0d) i++;
        lastCopy = i;
      }
    }
    if (parenDepth > 0 && stripStrings) base = out + ' ';
    else base = lastCopy === 0 ? src : out + src.slice(lastCopy);
  }
  if (stripStrings && base.includes('#')) {
    return base.replace(/\/[^\x00\t\n\f\r ()<>[\]{}/%]*#[0-9a-fA-F]{2}[^\x00\t\n\f\r ()<>[\]{}/%]*/g, decodePdfNameNonDelim);
  }
  return base;
}

function extractBalancedDictAt(src: string, fromPos: number): string | null {
  const start = src.indexOf('<<', fromPos);
  if (start < 0) return null;
  let depth = 0;
  let parenDepth = 0;
  let i = start;
  while (i < src.length - 1) {
    const c = src.charCodeAt(i);
    if (c === 0x5c /* \ */ && parenDepth > 0) {
      i += 2;
      continue;
    }
    if (c === 0x28 /* ( */) {
      parenDepth++;
      i++;
      continue;
    }
    if (c === 0x29 /* ) */ && parenDepth > 0) {
      parenDepth--;
      i++;
      continue;
    }
    if (parenDepth === 0 && c === 0x25 /* % */) {
      while (i < src.length && src.charCodeAt(i) !== 0x0a && src.charCodeAt(i) !== 0x0d) i++;
      continue;
    }
    if (parenDepth === 0 && c === 0x3c /* < */ && src.charCodeAt(i + 1) === 0x3c) {
      depth++;
      i += 2;
      continue;
    }
    if (parenDepth === 0 && c === 0x3e /* > */ && src.charCodeAt(i + 1) === 0x3e) {
      depth--;
      if (depth === 0) return src.slice(start, i + 2);
      i += 2;
      continue;
    }
    i++;
  }
  return null;
}

function extractPdfContentSegments(
  content: string,
  state: { inBt: boolean; pendingDoName?: string } = { inBt: false },
  emitDoTokens = false,
): PdfContentSegment[] {
  const segments: PdfContentSegment[] = [];
  const n = content.length;
  const isDelim = (ch: number) =>
    ch <= 0x20 || ch === 0x28 || ch === 0x29 || ch === 0x3c || ch === 0x3e || ch === 0x5b || ch === 0x5d || ch === 0x7b || ch === 0x7d || ch === 0x2f || ch === 0x25;
  const matchesKw = (pos: number, kw: string): boolean =>
    content.startsWith(kw, pos) &&
    (pos === 0 || (isDelim(content.charCodeAt(pos - 1)) && content.charCodeAt(pos - 1) !== 0x2f /* / */)) &&
    (pos + kw.length >= n || isDelim(content.charCodeAt(pos + kw.length)));

  let i = 0;
  let blockStart = state.inBt ? 0 : -1;
  let orphanStart = 0;
  let parenDepth = 0;
  if (!state.inBt && state.pendingDoName && emitDoTokens) {
    let lead = 0;
    while (lead < n) {
      const ch = content.charCodeAt(lead);
      if (ch <= 0x20) {
        lead++;
        continue;
      }
      if (ch === 0x25 /* % */) {
        while (lead < n && content.charCodeAt(lead) !== 0x0a && content.charCodeAt(lead) !== 0x0d) lead++;
        continue;
      }
      break;
    }
    if (lead < n && matchesKw(lead, 'Do')) {
      segments.push({ kind: 'do', name: state.pendingDoName });
      state.pendingDoName = undefined;
      i = lead + 2;
      orphanStart = i;
    } else if (lead < n) {
      state.pendingDoName = undefined;
    }
  } else if (!emitDoTokens) {
    state.pendingDoName = undefined;
  }
  while (i < n) {
    if (state.inBt) {
      const c = content.charCodeAt(i);
      if (c === 0x5c /* \ */ && parenDepth > 0) {
        i += 2;
        continue;
      }
      if (c === 0x28 /* ( */) {
        parenDepth++;
        i++;
        continue;
      }
      if (c === 0x29 /* ) */ && parenDepth > 0) {
        parenDepth--;
        i++;
        continue;
      }
      if (parenDepth === 0 && c === 0x25 /* % */) {
        // Skip comments cleanly inside BT..ET without splitting operand from operator
        while (i < n && content.charCodeAt(i) !== 0x0a && content.charCodeAt(i) !== 0x0d) i++;
        continue;
      }
      if (parenDepth === 0 && matchesKw(i, 'ET')) {
        segments.push({ kind: 'bt', block: content.slice(blockStart, i), closed: true });
        state.inBt = false;
        blockStart = -1;
        i += 2;
        orphanStart = i;
        continue;
      }
      i++;
      continue;
    }
    // Outside BT..ET, still track (...) literal parenDepth so `/ActualText (20%)` or `(/Fm1 Do)` is ignored
    const c = content.charCodeAt(i);
    if (c === 0x5c /* \ */ && parenDepth > 0) {
      i += 2;
      continue;
    }
    if (c === 0x28 /* ( */) {
      parenDepth++;
      i++;
      continue;
    }
    if (c === 0x29 /* ) */ && parenDepth > 0) {
      parenDepth--;
      i++;
      continue;
    }
    if (parenDepth === 0 && c === 0x25 /* % */) {
      while (i < n && content.charCodeAt(i) !== 0x0a && content.charCodeAt(i) !== 0x0d) i++;
      continue;
    }
    // Skip inline image operators (`BI ... ID <binary> EI`) outside BT..ET text blocks
    if (parenDepth === 0 && matchesKw(i, 'BI') && i + 2 < n && (content.charCodeAt(i + 2) <= 0x20 || content[i + 2] === '/')) {
      const idMatch = /(?:^|\s)ID(?:\r\n|\n|\r|\s)/.exec(content.slice(i + 2));
      if (idMatch) {
        const dataStart = i + 2 + idMatch.index + idMatch[0].length;
        const eiMatch = /(?:\r\n|\n|\r|\s)EI(?:\r\n|\n|\r|\s|$)/.exec(content.slice(dataStart));
        if (eiMatch) {
          i = dataStart + eiMatch.index + eiMatch[0].length;
          orphanStart = i;
          continue;
        }
      }
    }
    if (parenDepth === 0 && matchesKw(i, 'BT')) {
      state.inBt = true;
      blockStart = i + 2;
      parenDepth = 0;
      i += 2;
      continue;
    }
    // Support trailing `(two) Tj ET` fragments when /Contents lists split streams out of physical order
    if (parenDepth === 0 && matchesKw(i, 'ET')) {
      if (i > orphanStart) {
        segments.push({ kind: 'bt', block: content.slice(orphanStart, i), closed: true });
      }
      i += 2;
      orphanStart = i;
      continue;
    }
    // Detect `/FormName Do` operators across all valid non-delimiter PDF name bytes + `#XX` + `%` comments
    if (emitDoTokens && parenDepth === 0 && c === 0x2f /* / */) {
      const nameStart = i + 1;
      let nameEnd = nameStart;
      while (nameEnd < n && !isDelim(content.charCodeAt(nameEnd))) nameEnd++;
      if (nameEnd > nameStart) {
        let wsEnd = nameEnd;
        while (wsEnd < n) {
          const wch = content.charCodeAt(wsEnd);
          if (wch <= 0x20) {
            wsEnd++;
            continue;
          }
          if (wch === 0x25 /* % */) {
            while (wsEnd < n && content.charCodeAt(wsEnd) !== 0x0a && content.charCodeAt(wsEnd) !== 0x0d) wsEnd++;
            continue;
          }
          break;
        }
        if (wsEnd > nameEnd && matchesKw(wsEnd, 'Do')) {
          segments.push({ kind: 'do', name: decodePdfName(content.slice(nameStart, nameEnd)) });
          i = wsEnd + 2;
          orphanStart = i;
          continue;
        }
        if (wsEnd >= n) {
          state.pendingDoName = decodePdfName(content.slice(nameStart, nameEnd));
          break;
        }
      }
    }
    i++;
  }
  if (state.inBt && blockStart >= 0 && blockStart < n) {
    segments.push({ kind: 'bt', block: content.slice(blockStart), closed: false });
  }
  return segments;
}

function skipPdfInlineWsAndComments(src: string, pos: number): number {
  let p = pos;
  const n = src.length;
  while (p < n) {
    const ch = src.charCodeAt(p);
    if (ch <= 0x20) {
      p++;
      continue;
    }
    if (ch === 0x25 /* % */) {
      while (p < n && src.charCodeAt(p) !== 0x0a && src.charCodeAt(p) !== 0x0d) p++;
      continue;
    }
    break;
  }
  return p;
}

function readBalancedPdfLiteral(src: string, openParenIdx: number): { literal: string; nextIdx: number } | null {
  let depth = 1;
  let pos = openParenIdx + 1;
  while (pos < src.length && depth > 0) {
    const ch = src.charCodeAt(pos);
    if (ch === 0x5c /* \ */) {
      pos += 2;
      continue;
    }
    if (ch === 0x28 /* ( */) depth++;
    else if (ch === 0x29 /* ) */) depth--;
    pos++;
  }
  if (depth !== 0) return null;
  return { literal: src.slice(openParenIdx + 1, pos - 1), nextIdx: pos };
}

interface PdfCMapRange {
  byteLen: number;
  lo: number;
  hi: number;
  dstPrefix: string;
  dstStartCode: number;
  isSurrogateRange: boolean;
  maxUnit: number;
  order?: number;
}

interface PdfToUnicodeCMap {
  map: Map<string, string>;
  rangesByByteLen: Map<number, PdfCMapRange[]>;
  codeLens: number[];
}

interface FontEntry {
  fontObjId?: number;
  toUnicodeStreamId?: number;
}
type FontMap = Map<string, FontEntry>;
interface FontScope {
  id: number;
  key: string;
  own: FontMap;
  parent: FontScope | null;
}

const MAX_CMAP_RANGE = 4096;
const MAX_CMAP_ENTRIES = 16_384;
const MAX_CMAP_SCALAR_RANGES = 4096;
const MAX_CMAP_NORMALIZED_SEGMENTS = 16_384;

function decodePdfUtf16BeHex(hexRaw: string): string | null {
  const hex = hexRaw.replace(/\s+/g, '');
  if (!hex || hex.length % 2 !== 0 || /[^0-9a-fA-F]/.test(hex)) return null;
  if (hex.length === 2) {
    const code = parseInt(hex, 16);
    return Number.isFinite(code) && code !== 0 ? String.fromCharCode(code) : '';
  }
  const padded = hex.length % 4 === 0 ? hex : `00${hex}`;
  let out = '';
  for (let i = 0; i + 4 <= padded.length; i += 4) {
    const u = parseInt(padded.slice(i, i + 4), 16);
    if (!Number.isFinite(u) || u === 0) continue;
    if (u >= 0xd800 && u <= 0xdbff && i + 8 <= padded.length) {
      const low = parseInt(padded.slice(i + 4, i + 8), 16);
      if (low >= 0xdc00 && low <= 0xdfff) {
        const cp = 0x10000 + ((u - 0xd800) << 10) + (low - 0xdc00);
        out += String.fromCodePoint(cp);
        i += 4;
        continue;
      }
    }
    out += String.fromCharCode(u);
  }
  return out;
}

function buildPdfCMapRange(
  byteLen: number,
  lo: number,
  hi: number,
  dstStartHexRaw: string,
): PdfCMapRange | null {
  const dstStartHex = dstStartHexRaw.replace(/\s+/g, '').toUpperCase();
  if (!dstStartHex || dstStartHex.length % 2 !== 0 || /[^0-9A-F]/.test(dstStartHex)) return null;
  if (dstStartHex.length === 2) {
    const startCode = parseInt(dstStartHex, 16);
    if (!Number.isFinite(startCode)) return null;
    return {
      byteLen,
      lo,
      hi,
      dstPrefix: '',
      dstStartCode: startCode,
      isSurrogateRange: false,
      maxUnit: 0xff,
    };
  }
  const norm = dstStartHex.length % 4 === 0 ? dstStartHex : `00${dstStartHex}`;
  if (norm.length >= 8) {
    const hiUnit = parseInt(norm.slice(-8, -4), 16);
    const loUnit = parseInt(norm.slice(-4), 16);
    if (hiUnit >= 0xd800 && hiUnit <= 0xdbff && loUnit >= 0xdc00 && loUnit <= 0xdfff) {
      const prefixHex = norm.slice(0, -8);
      const dstPrefix = prefixHex ? (decodePdfUtf16BeHex(prefixHex) ?? '') : '';
      const startCp = 0x10000 + ((hiUnit - 0xd800) << 10) + (loUnit - 0xdc00);
      return {
        byteLen,
        lo,
        hi,
        dstPrefix,
        dstStartCode: startCp,
        isSurrogateRange: true,
        maxUnit: 0x10ffff,
      };
    }
  }
  const prefixHex = norm.slice(0, -4);
  const dstPrefix = prefixHex ? (decodePdfUtf16BeHex(prefixHex) ?? '') : '';
  const startUnit = parseInt(norm.slice(-4), 16);
  if (!Number.isFinite(startUnit)) return null;
  return {
    byteLen,
    lo,
    hi,
    dstPrefix,
    dstStartCode: startUnit,
    isSurrogateRange: false,
    maxUnit: 0xffff,
  };
}

function lookupPdfCMapRange(range: PdfCMapRange, code: number): string {
  const offset = code - range.lo;
  if (range.isSurrogateRange) {
    const cp = range.dstStartCode + offset;
    if (cp < 0 || cp > 0x10ffff) return '';
    return range.dstPrefix + String.fromCodePoint(cp);
  }
  const unit = range.dstStartCode + offset;
  if (unit === 0) return range.dstPrefix;
  if (unit > range.maxUnit) return '';
  return range.dstPrefix + String.fromCharCode(unit);
}

function parsePdfToUnicodeCMap(rawCmapText: string): PdfToUnicodeCMap | null {
  const cmapText = stripPdfCommentsAndStrings(rawCmapText, false);
  const map = new Map<string, string>();
  const ranges: PdfCMapRange[] = [];
  const codeLenSet = new Set<number>();

  const csRe = /begincodespacerange\b([\s\S]*?)endcodespacerange/g;
  let m: RegExpExecArray | null;
  while ((m = csRe.exec(cmapText)) !== null) {
    const pairRe = /<([0-9a-fA-F\s]+)>\s*<([0-9a-fA-F\s]+)>/g;
    let pm: RegExpExecArray | null;
    while ((pm = pairRe.exec(m[1]!)) !== null) {
      const loHex = pm[1]!.replace(/\s+/g, '');
      if (!loHex) continue;
      const byteLen = Math.ceil(loHex.length / 2);
      if (byteLen >= 1 && byteLen <= 4) codeLenSet.add(byteLen);
    }
  }

  const bfCharRe = /beginbfchar\b([\s\S]*?)endbfchar/g;
  while ((m = bfCharRe.exec(cmapText)) !== null && map.size < MAX_CMAP_ENTRIES) {
    const pairRe = /<([0-9a-fA-F\s]+)>\s*<([0-9a-fA-F\s]+)>/g;
    let pm: RegExpExecArray | null;
    while ((pm = pairRe.exec(m[1]!)) !== null && map.size < MAX_CMAP_ENTRIES) {
      const src = pm[1]!.replace(/\s+/g, '').toUpperCase();
      if (!src) continue;
      const dst = decodePdfUtf16BeHex(pm[2]!);
      if (dst !== null) {
        map.set(src, dst);
        const byteLen = Math.ceil(src.length / 2);
        if (byteLen >= 1 && byteLen <= 4) codeLenSet.add(byteLen);
      }
    }
  }

  const sliceCMapRange = (r: PdfCMapRange, subLo: number, subHi: number): PdfCMapRange => ({
    ...r,
    lo: subLo,
    hi: subHi,
    dstStartCode: r.dstStartCode + (subLo - r.lo),
  });

  const isHigherPriorityRange = (a: PdfCMapRange, b: PdfCMapRange): boolean => {
    const spanA = a.hi - a.lo;
    const spanB = b.hi - b.lo;
    if (spanA !== spanB) return spanA < spanB;
    return (a.order ?? 0) > (b.order ?? 0);
  };

  const normalizeDisjointCMapRanges = (raw: PdfCMapRange[]): PdfCMapRange[] => {
    if (raw.length <= 1) return raw;
    const bounds = new Set<number>();
    for (const r of raw) {
      bounds.add(r.lo);
      bounds.add(r.hi + 1);
    }
    const pts = [...bounds].sort((a, b) => a - b);
    const sortedByLo = [...raw].sort((a, b) => (a.lo - b.lo) || (a.hi - b.hi));
    const active: PdfCMapRange[] = [];
    const out: PdfCMapRange[] = [];
    let rPtr = 0;
    for (let i = 0; i + 1 < pts.length && out.length < MAX_CMAP_NORMALIZED_SEGMENTS; i++) {
      const segLo = pts[i]!;
      const segHi = pts[i + 1]! - 1;
      if (segLo > segHi) continue;
      while (rPtr < sortedByLo.length && sortedByLo[rPtr]!.lo <= segLo) {
        if (sortedByLo[rPtr]!.hi >= segLo) active.push(sortedByLo[rPtr]!);
        rPtr++;
      }
      let winner: PdfCMapRange | null = null;
      for (let j = active.length - 1; j >= 0; j--) {
        const cand = active[j]!;
        if (cand.hi < segLo) {
          active.splice(j, 1);
          continue;
        }
        if (!winner || isHigherPriorityRange(cand, winner)) {
          winner = cand;
        }
      }
      if (winner) {
        const piece = sliceCMapRange(winner, segLo, segHi);
        const prev = out[out.length - 1];
        if (
          prev &&
          prev.hi + 1 === piece.lo &&
          prev.dstPrefix === piece.dstPrefix &&
          prev.isSurrogateRange === piece.isSurrogateRange &&
          prev.maxUnit === piece.maxUnit &&
          prev.dstStartCode + (piece.lo - prev.lo) === prev.dstStartCode
        ) {
          prev.hi = piece.hi;
        } else {
          out.push(piece);
        }
      }
    }
    return out;
  };

  const bfRangeRe = /beginbfrange\b([\s\S]*?)endbfrange/g;
  let rangeOrder = 0;
  while ((m = bfRangeRe.exec(cmapText)) !== null) {
    const body = m[1]!;
    const entryRe = /<([0-9a-fA-F\s]+)>\s*<([0-9a-fA-F\s]+)>\s*(?:\[([\s\S]*?)\]|<([0-9a-fA-F\s]+)>)/g;
    let em: RegExpExecArray | null;
    while ((em = entryRe.exec(body)) !== null) {
      const loHex = em[1]!.replace(/\s+/g, '').toUpperCase();
      const hiHex = em[2]!.replace(/\s+/g, '').toUpperCase();
      if (!loHex || !hiHex) continue;
      const hexWidth = loHex.length;
      const byteLen = Math.ceil(hexWidth / 2);
      if (byteLen < 1 || byteLen > 4) continue;
      const lo = parseInt(loHex, 16);
      const hi = parseInt(hiHex, 16);
      if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi < lo) continue;
      codeLenSet.add(byteLen);
      if (em[3] !== undefined) {
        if (map.size >= MAX_CMAP_ENTRIES) continue;
        const count = Math.min(hi - lo + 1, MAX_CMAP_RANGE);
        const arrRe = /<([0-9a-fA-F\s]+)>/g;
        let am: RegExpExecArray | null;
        let offset = 0;
        while ((am = arrRe.exec(em[3])) !== null && offset < count && map.size < MAX_CMAP_ENTRIES) {
          const dst = decodePdfUtf16BeHex(am[1]!);
          if (dst !== null) {
            const key = (lo + offset).toString(16).toUpperCase().padStart(hexWidth, '0');
            map.set(key, dst);
          }
          offset += 1;
        }
      } else if (em[4] !== undefined && ranges.length < MAX_CMAP_SCALAR_RANGES) {
        const range = buildPdfCMapRange(byteLen, lo, hi, em[4]!);
        if (range) {
          range.order = ++rangeOrder;
          ranges.push(range);
        }
      }
    }
  }

  if (map.size === 0 && ranges.length === 0) return null;
  const rangesByByteLen = new Map<number, PdfCMapRange[]>();
  for (const r of ranges) {
    let list = rangesByByteLen.get(r.byteLen);
    if (!list) {
      list = [];
      rangesByByteLen.set(r.byteLen, list);
    }
    list.push(r);
  }
  for (const [bLen, list] of rangesByByteLen) {
    rangesByByteLen.set(bLen, normalizeDisjointCMapRanges(list));
  }
  const codeLens = codeLenSet.size > 0 ? [...codeLenSet].sort((a, b) => b - a) : [2, 1];
  return { map, rangesByByteLen, codeLens };
}

function findPdfCMapRange(sorted: PdfCMapRange[], code: number): PdfCMapRange | null {
  let lo = 0;
  let hi = sorted.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const r = sorted[mid]!;
    if (code < r.lo) hi = mid - 1;
    else if (code > r.hi) lo = mid + 1;
    else return r;
  }
  return null;
}

function decodePdfHexString(hexRaw: string, cmap: PdfToUnicodeCMap | null): string {
  let hex = hexRaw.replace(/\s+/g, '').toUpperCase();
  if (!hex || /[^0-9A-F]/.test(hex)) return '';
  if (hex.length % 2 === 1) hex += '0';
  if (cmap) {
    let out = '';
    let i = 0;
    while (i < hex.length) {
      let matched = false;
      for (const byteLen of cmap.codeLens) {
        const step = byteLen * 2;
        if (i + step <= hex.length) {
          const sliceHex = hex.slice(i, i + step);
          const mapped = cmap.map.get(sliceHex);
          if (mapped !== undefined) {
            out += mapped;
            i += step;
            matched = true;
            break;
          }
          const sortedRanges = cmap.rangesByByteLen.get(byteLen);
          if (sortedRanges && sortedRanges.length > 0) {
            const code = parseInt(sliceHex, 16);
            const bestRange = findPdfCMapRange(sortedRanges, code);
            if (bestRange) {
              out += lookupPdfCMapRange(bestRange, code);
              i += step;
              matched = true;
              break;
            }
          }
        }
      }
      if (!matched) {
        const fallbackStep = Math.min(cmap.codeLens[cmap.codeLens.length - 1]! * 2, hex.length - i);
        i += Math.max(2, fallbackStep);
      }
    }
    return out;
  }
  if (hex.startsWith('FEFF')) {
    return decodePdfUtf16BeHex(hex.slice(4)) ?? '';
  }
  let out = '';
  for (let i = 0; i + 2 <= hex.length; i += 2) {
    const code = parseInt(hex.slice(i, i + 2), 16);
    if (Number.isFinite(code) && code !== 0) out += decodeWinAnsiCode(code);
  }
  return out;
}

function lookupFontScope(scope: FontScope | null, name: string): FontEntry | null {
  for (let cur = scope; cur !== null; cur = cur.parent) {
    if (cur.own.has(name)) return cur.own.get(name) ?? null;
  }
  return null;
}

interface PdfTextFontContext {
  currentFont?: string;
  getCMap: (fontName: string) => PdfToUnicodeCMap | null;
}

function collectPdfTextOperatorsFromBlock(block: string, out: string[], fontCtx?: PdfTextFontContext): void {
  // Preserve exact reading order across nested `((...)) Tj`, `'`, `"`, `<hex> Tj`, `[...] TJ`, `/Font size Tf`, and inline `%` comments
  const n = block.length;
  let i = 0;
  const isOpBoundary = (pos: number) =>
    pos >= n || block.charCodeAt(pos) <= 0x20 || block[pos] === '/' || block[pos] === '(' || block[pos] === '[' || block[pos] === '<' || block[pos] === '%';
  const activeCMap = () => (fontCtx?.currentFont ? fontCtx.getCMap(fontCtx.currentFont) : null);
  const matchShowTextOp = (pos: number): number | null => {
    if (block.startsWith('Tj', pos) && isOpBoundary(pos + 2)) return pos + 2;
    if ((block[pos] === "'" || block[pos] === '"') && isOpBoundary(pos + 1)) return pos + 1;
    return null;
  };
  while (i < n) {
    const c = block.charCodeAt(i);
    if (c === 0x25 /* % */) {
      while (i < n && block.charCodeAt(i) !== 0x0a && block.charCodeAt(i) !== 0x0d) i++;
      continue;
    }
    if (c === 0x2f /* / */ && fontCtx) {
      let nameEnd = i + 1;
      while (nameEnd < n) {
        const nc = block.charCodeAt(nameEnd);
        if (nc <= 0x20 || nc === 0x28 || nc === 0x29 || nc === 0x3c || nc === 0x3e || nc === 0x5b || nc === 0x5d || nc === 0x7b || nc === 0x7d || nc === 0x2f || nc === 0x25) break;
        nameEnd++;
      }
      if (nameEnd > i + 1) {
        let p = skipPdfInlineWsAndComments(block, nameEnd);
        const numStart = p;
        while (p < n) {
          const dc = block.charCodeAt(p);
          if ((dc >= 0x30 && dc <= 0x39) || dc === 0x2e || dc === 0x2d || dc === 0x2b) p++;
          else break;
        }
        if (p > numStart) {
          p = skipPdfInlineWsAndComments(block, p);
          if (block.startsWith('Tf', p) && isOpBoundary(p + 2)) {
            fontCtx.currentFont = decodePdfName(block.slice(i + 1, nameEnd));
            i = p + 2;
            continue;
          }
        }
      }
      i = nameEnd;
      continue;
    }
    if (c === 0x3c /* < */ && i + 1 < n && block.charCodeAt(i + 1) !== 0x3c) {
      const gt = block.indexOf('>', i + 1);
      if (gt < 0) {
        i++;
        continue;
      }
      const p = skipPdfInlineWsAndComments(block, gt + 1);
      const afterOp = matchShowTextOp(p);
      if (afterOp !== null) {
        const decoded = decodePdfHexString(block.slice(i + 1, gt), activeCMap());
        if (decoded && !hasInvalidExtractedControlChars(decoded)) {
          const t = decoded.trim();
          if (t) out.push(t);
        }
        i = afterOp;
        continue;
      }
      i = gt + 1;
      continue;
    }
    if (c === 0x28 /* ( */) {
      const lit = readBalancedPdfLiteral(block, i);
      if (!lit) {
        i++;
        continue;
      }
      const p = skipPdfInlineWsAndComments(block, lit.nextIdx);
      const afterOp = matchShowTextOp(p);
      if (afterOp !== null) {
        const raw = decodePdfLiteralText(lit.literal, activeCMap());
        if (raw && !hasInvalidExtractedControlChars(raw)) {
          const t = raw.trim();
          if (t) out.push(t);
        }
        i = afterOp;
        continue;
      }
      i = lit.nextIdx;
      continue;
    }
    if (c === 0x5b /* [ */) {
      const pieces: string[] = [];
      let pendingSpace = false;
      let p = i + 1;
      while (p < n) {
        const ac = block.charCodeAt(p);
        if (ac === 0x25 /* % */) {
          while (p < n && block.charCodeAt(p) !== 0x0a && block.charCodeAt(p) !== 0x0d) p++;
          continue;
        }
        if (ac === 0x5d /* ] */) {
          p++;
          break;
        }
        if (ac === 0x3c /* < */ && p + 1 < n && block.charCodeAt(p + 1) !== 0x3c) {
          const gt = block.indexOf('>', p + 1);
          if (gt < 0) {
            p++;
            continue;
          }
          const decoded = decodePdfHexString(block.slice(p + 1, gt), activeCMap());
          if (decoded && !hasInvalidExtractedControlChars(decoded)) {
            if (pendingSpace && !/^\s/.test(decoded)) pieces.push(' ');
            pendingSpace = false;
            pieces.push(decoded);
          }
          p = gt + 1;
          continue;
        }
        if (ac === 0x28 /* ( */) {
          const lit = readBalancedPdfLiteral(block, p);
          if (!lit) {
            p++;
            continue;
          }
          const piece = decodePdfLiteralText(lit.literal, activeCMap());
          if (piece && !hasInvalidExtractedControlChars(piece)) {
            if (pendingSpace && !/^\s/.test(piece)) pieces.push(' ');
            pendingSpace = false;
            pieces.push(piece);
          }
          p = lit.nextIdx;
          continue;
        }
        if (ac === 0x2d /* - */ || ac === 0x2b /* + */ || (ac >= 0x30 && ac <= 0x39) || ac === 0x2e /* . */) {
          const numStart = p;
          p++;
          while (p < n) {
            const dc = block.charCodeAt(p);
            if ((dc >= 0x30 && dc <= 0x39) || dc === 0x2e) p++;
            else break;
          }
          const kern = Number(block.slice(numStart, p));
          if (Number.isFinite(kern) && kern < -180 && pieces.length > 0 && !/\s$/.test(pieces[pieces.length - 1]!)) {
            pendingSpace = true;
          }
          continue;
        }
        p++;
      }
      p = skipPdfInlineWsAndComments(block, p);
      if (block.startsWith('TJ', p) && isOpBoundary(p + 2)) {
        const joined = pieces.join('').trim();
        if (joined) out.push(joined);
        i = p + 2;
        continue;
      }
      i = p;
      continue;
    }
    i++;
  }
}

function extractTopLevelDictValue(cleanDict: string, key: string): string | null {
  const trimmed = cleanDict.trimStart();
  const base = trimmed.startsWith('<<') ? 2 : 0;
  let dictDepth = 0;
  let arrayDepth = 0;
  for (let i = base; i < trimmed.length; i++) {
    const c = trimmed.charCodeAt(i);
    if (c === 0x3c && trimmed.charCodeAt(i + 1) === 0x3c) {
      dictDepth++;
      i++;
      continue;
    }
    if (c === 0x3e && trimmed.charCodeAt(i + 1) === 0x3e) {
      if (dictDepth === 0) break;
      dictDepth--;
      i++;
      continue;
    }
    if (c === 0x5b /* [ */) {
      arrayDepth++;
      continue;
    }
    if (c === 0x5d /* ] */ && arrayDepth > 0) {
      arrayDepth--;
      continue;
    }
    if (dictDepth === 0 && arrayDepth === 0 && trimmed.startsWith(key, i)) {
      const afterKeyPos = i + key.length;
      const nextCh = afterKeyPos < trimmed.length ? trimmed.charCodeAt(afterKeyPos) : 0x20;
      if (nextCh <= 0x20 || nextCh === 0x3c || nextCh === 0x5b || nextCh === 0x2f) {
        return trimmed.slice(afterKeyPos);
      }
    }
  }
  return null;
}

function extractTopLevelFilterValue(cleanDict: string): string | null {
  const raw = extractTopLevelDictValue(cleanDict, '/Filter');
  if (!raw) return null;
  const s = raw.trimStart();
  if (s.startsWith('[')) {
    const endIdx = s.indexOf(']');
    return endIdx >= 0 ? s.slice(0, endIdx + 1) : s;
  }
  const m = /^(\/[^\x00\t\n\f\r ()<>[\]{}/%]+)/.exec(s);
  return m ? m[1]! : null;
}

function findStreamEndIndex(latin: string, streamStart: number, dict: string): number {
  const cleanDict = stripPdfCommentsAndStrings(dict, true);
  const lengthVal = extractTopLevelDictValue(cleanDict, '/Length');
  const lenMatch = lengthVal ? /^\s*(\d+)(?!\s+\d+\s+R)\b/.exec(lengthVal) : null;
  if (lenMatch) {
    const declaredLen = Number(lenMatch[1]);
    if (Number.isSafeInteger(declaredLen) && declaredLen >= 0 && streamStart + declaredLen <= latin.length) {
      const after = latin.slice(streamStart + declaredLen, streamStart + declaredLen + 24);
      if (/^(?:\r\n|\n|\r)?endstream\b/.test(after)) {
        return streamStart + declaredLen;
      }
    }
  }
  const endRe = /(?:\r\n|\n|\r)endstream\b/g;
  endRe.lastIndex = streamStart;
  const endMatch = endRe.exec(latin);
  return endMatch ? endMatch.index : -1;
}

type XObjMap = Map<string, number | null>;

interface XObjScope {
  id: number;
  key: string;
  own: XObjMap;
  parent: XObjScope | null;
}

interface PdfInflateBudget {
  remainingInflateBytes: number;
  hitLimit: boolean;
  inflateLimitHit: boolean;
}

function readPdfStreamContent(
  latin: string,
  cleanDict: string,
  streamStart: number,
  streamEnd: number,
  budget: PdfInflateBudget,
): string | null {
  const topSubtype = extractTopLevelDictValue(cleanDict, '/Subtype');
  const topFilter = extractTopLevelFilterValue(cleanDict);
  const isImageSubtype = Boolean(topSubtype && /^\s*\/Image\b/i.test(topSubtype));
  const isBinaryImageFilter = Boolean(topFilter && /\/(?:DCTDecode|JPXDecode|JBIG2Decode|CCITTFaxDecode)\b/i.test(topFilter));
  if (isImageSubtype || isBinaryImageFilter) {
    return null;
  }
  const rawSlice = Buffer.from(latin.slice(streamStart, streamEnd), 'latin1');
  const isFlate = Boolean(topFilter && /\/FlateDecode\b/i.test(topFilter));
  if (isFlate) {
    if (budget.remainingInflateBytes <= 0) {
      budget.hitLimit = true;
      budget.inflateLimitHit = true;
      return null;
    }
    try {
      const inflated = zlib.inflateSync(rawSlice, { maxOutputLength: budget.remainingInflateBytes }).toString('latin1');
      budget.remainingInflateBytes = Math.max(0, budget.remainingInflateBytes - inflated.length);
      return inflated;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ERR_BUFFER_TOO_LARGE') {
        budget.remainingInflateBytes = 0;
        budget.hitLimit = true;
        budget.inflateLimitHit = true;
      }
      return null;
    }
  }
  if (budget.remainingInflateBytes > 0) {
    try {
      const inflated = zlib.inflateSync(rawSlice, { maxOutputLength: budget.remainingInflateBytes }).toString('latin1');
      budget.remainingInflateBytes = Math.max(0, budget.remainingInflateBytes - inflated.length);
      return inflated;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ERR_BUFFER_TOO_LARGE') {
        budget.remainingInflateBytes = 0;
        budget.hitLimit = true;
        budget.inflateLimitHit = true;
        return null;
      }
    }
  }
  return latin.slice(streamStart, streamEnd);
}

function extractTopLevelPdfSubDict(cleanContainer: string, dictKey: string): string | null {
  const topVal = extractTopLevelDictValue(cleanContainer, dictKey);
  if (!topVal) return null;
  const trimmed = topVal.trimStart();
  if (!trimmed.startsWith('<<')) return null;
  return extractBalancedDictAt(trimmed, 0);
}

function lookupXObjScope(scope: XObjScope | null, name: string): number | null {
  for (let cur = scope; cur !== null; cur = cur.parent) {
    if (cur.own.has(name)) return cur.own.get(name) ?? null;
  }
  return null;
}

interface ParsedPdfStream {
  objNum: number | null;
  dict: string;
  streamStart: number;
  streamEnd: number;
}

interface RawPdfObjDef {
  objNum: number;
  defStart: number;
  bodyStart: number;
  endObjIdx: number;
  streamIdx: number | null;
}

function scanPdfTopLevel(latin: string): {
  parsedStreams: ParsedPdfStream[];
  rawDefs: RawPdfObjDef[];
  trailerRoots: Array<{ pos: number; catalogId: number }>;
} {
  const n = latin.length;
  const parsedStreams: ParsedPdfStream[] = [];
  const rawDefs: RawPdfObjDef[] = [];
  const trailerRoots: Array<{ pos: number; catalogId: number }> = [];
  const isDelim = (ch: number) =>
    ch <= 0x20 || ch === 0x28 || ch === 0x29 || ch === 0x3c || ch === 0x3e || ch === 0x5b || ch === 0x5d || ch === 0x7b || ch === 0x7d || ch === 0x2f || ch === 0x25;
  const objHdrRe = /(\d+)[ \t\r\n\f\x00]+\d+[ \t\r\n\f\x00]+obj(?=$|[\x00\t\n\f\r ()<>[\]{}/%])/y;

  let p = 0;
  let dictDepth = 0;
  let curDictStart = -1;
  let lastDictStart = -1;
  let lastDictEnd = -1;
  let activeObj: RawPdfObjDef | null = null;
  let pendingTrailerPos = -1;

  while (p < n) {
    const c = latin.charCodeAt(p);
    if (c <= 0x20) {
      p++;
      continue;
    }
    if (c === 0x25 /* % */) {
      while (p < n && latin.charCodeAt(p) !== 0x0a && latin.charCodeAt(p) !== 0x0d) p++;
      continue;
    }
    if (c === 0x28 /* ( */) {
      let parenDepth = 1;
      p++;
      while (p < n && parenDepth > 0) {
        const sc = latin.charCodeAt(p);
        if (sc === 0x5c /* \ */) {
          p += 2;
          continue;
        }
        if (sc === 0x28) parenDepth++;
        else if (sc === 0x29) parenDepth--;
        p++;
      }
      continue;
    }
    if (c === 0x2f /* / */) {
      p++;
      while (p < n && !isDelim(latin.charCodeAt(p))) p++;
      continue;
    }
    if (c === 0x3c /* < */) {
      if (p + 1 < n && latin.charCodeAt(p + 1) === 0x3c) {
        if (dictDepth === 0) curDictStart = p;
        dictDepth++;
        p += 2;
        continue;
      }
      // Single `<...>`: hex string — stop cleanly at matching `>` without consuming following `>>`
      p++;
      while (p < n && latin.charCodeAt(p) !== 0x3e) p++;
      if (p < n) p++;
      continue;
    }
    if (c === 0x3e /* > */ && p + 1 < n && latin.charCodeAt(p + 1) === 0x3e && dictDepth > 0) {
      dictDepth--;
      if (dictDepth === 0 && curDictStart >= 0) {
        lastDictStart = curDictStart;
        lastDictEnd = p + 2;
        curDictStart = -1;
        if (pendingTrailerPos >= 0) {
          const cleanTrailer = stripPdfCommentsAndStrings(latin.slice(lastDictStart, lastDictEnd), true);
          const rootSlice = extractTopLevelDictValue(cleanTrailer, '/Root');
          const rootM = rootSlice ? /^\s*(\d+)\s+\d+\s+R\b/.exec(rootSlice) : null;
          if (rootM) trailerRoots.push({ pos: pendingTrailerPos, catalogId: Number(rootM[1]) });
          pendingTrailerPos = -1;
        }
      }
      p += 2;
      continue;
    }
    if (dictDepth === 0 && (p === 0 || isDelim(latin.charCodeAt(p - 1)))) {
      if (c >= 0x30 && c <= 0x39) {
        objHdrRe.lastIndex = p;
        const m = objHdrRe.exec(latin);
        if (m) {
          if (activeObj) {
            rawDefs.push({ ...activeObj, endObjIdx: p });
          }
          activeObj = {
            objNum: Number(m[1]),
            defStart: p,
            bodyStart: p + m[0].length,
            endObjIdx: -1,
            streamIdx: null,
          };
          lastDictStart = -1;
          pendingTrailerPos = -1;
          p += m[0].length;
          continue;
        }
      }
      if (c === 0x73 /* s */ && latin.startsWith('stream', p)) {
        const after = p + 6;
        const eolLen =
          after + 1 < n && latin[after] === '\r' && latin[after + 1] === '\n'
            ? 2
            : after < n && (latin[after] === '\n' || latin[after] === '\r')
              ? 1
              : 0;
        if (eolLen > 0) {
          const streamStart = after + eolLen;
          const dict = lastDictStart >= 0 ? latin.slice(lastDictStart, lastDictEnd) : '';
          const streamEnd = findStreamEndIndex(latin, streamStart, dict);
          if (streamEnd < 0) break;
          const sIdx = parsedStreams.length;
          parsedStreams.push({ objNum: activeObj?.objNum ?? null, dict, streamStart, streamEnd });
          if (activeObj) activeObj.streamIdx = sIdx;
          lastDictStart = -1;
          const nextEndKw = latin.indexOf('endstream', streamEnd);
          p = nextEndKw >= 0 ? nextEndKw + 9 : streamEnd;
          continue;
        }
      }
      if (c === 0x65 /* e */ && activeObj !== null && latin.startsWith('endobj', p) && (p + 6 >= n || isDelim(latin.charCodeAt(p + 6)))) {
        rawDefs.push({ ...activeObj, endObjIdx: p });
        activeObj = null;
        lastDictStart = -1;
        p += 6;
        continue;
      }
      if (c === 0x74 /* t */ && activeObj === null && latin.startsWith('trailer', p) && (p + 7 >= n || isDelim(latin.charCodeAt(p + 7)))) {
        pendingTrailerPos = p;
        lastDictStart = -1;
        p += 7;
        continue;
      }
    }
    if (!isDelim(c)) {
      p++;
      while (p < n && !isDelim(latin.charCodeAt(p))) p++;
    } else {
      p++;
    }
  }
  if (activeObj) rawDefs.push(activeObj);
  return { parsedStreams, rawDefs, trailerRoots };
}

function collectLogicalStreamOrder(
  latin: string,
  parsedStreams: ReadonlyArray<ParsedPdfStream>,
  rawDefs: ReadonlyArray<RawPdfObjDef>,
  trailerRoots: ReadonlyArray<{ pos: number; catalogId: number }>,
  budget: PdfInflateBudget,
): {
  orderedEntries: Array<{ streamIdx: number; xObjScope: XObjScope | null; fontScope: FontScope | null; pageId: number }>;
  byObjNum: Map<number, number[]>;
  objHeaderByNum: Map<number, string>;
  supersededStreams: Uint8Array;
  isFormStream: Uint8Array;
  getFormXObjScope: (formIdx: number, parentScope: XObjScope | null) => XObjScope | null;
  getFormFontScope: (formIdx: number, parentScope: FontScope | null) => FontScope | null;
} {
  // Build single authoritative latest-revision map across BOTH top-level objects and compressed /ObjStm containers
  const latestDefStartByObjNum = new Map<number, number>();
  for (const def of rawDefs) {
    latestDefStartByObjNum.set(def.objNum, def.defStart);
  }

  const supersededStreams = new Uint8Array(parsedStreams.length);
  const nonContentStreamIdx = new Uint8Array(parsedStreams.length);
  const isFormStream = new Uint8Array(parsedStreams.length);
  const byObjNum = new Map<number, number[]>();
  const objHeaderByNum = new Map<number, string>();
  const formXObjectStreams = new Set<number>();
  const objStmDefs: Array<{ defStart: number; streamIdx: number }> = [];

  for (const def of rawDefs) {
    const isLatest = latestDefStartByObjNum.get(def.objNum) === def.defStart;
    if (def.streamIdx !== null) {
      if (!isLatest) {
        supersededStreams[def.streamIdx] = 1;
        continue;
      }
      const cleanDict = stripPdfCommentsAndStrings(parsedStreams[def.streamIdx]!.dict, true);
      if (/\/Type\s*\/ObjStm\b/.test(cleanDict)) {
        nonContentStreamIdx[def.streamIdx] = 1;
        objStmDefs.push({ defStart: def.defStart, streamIdx: def.streamIdx });
        continue;
      }
      byObjNum.set(def.objNum, [def.streamIdx]);
      if (/\/Subtype\s*\/Form\b/i.test(cleanDict)) {
        formXObjectStreams.add(def.objNum);
        isFormStream[def.streamIdx] = 1;
        nonContentStreamIdx[def.streamIdx] = 1;
      }
    } else if (isLatest) {
      const headerEnd = def.endObjIdx >= 0 ? def.endObjIdx : Math.min(latin.length, def.bodyStart + 16384);
      objHeaderByNum.set(def.objNum, latin.slice(def.bodyStart, headerEnd));
    }
  }

  // Decode compressed /ObjStm containers BEFORE page-tree traversal; any unreadable superseding /ObjStm invalidates earlier objects
  let unreadableObjStmPos = -1;
  for (const { defStart, streamIdx } of objStmDefs) {
    const entry = parsedStreams[streamIdx]!;
    const cleanDict = stripPdfCommentsAndStrings(entry.dict, true);
    const nMatch = /\/N\s+(\d+)/.exec(cleanDict);
    const firstMatch = /\/First\s+(\d+)/.exec(cleanDict);
    const topFilter = extractTopLevelFilterValue(cleanDict);
    const hasUnsupportedFilter = Boolean(
      topFilter && /\/(?!FlateDecode\b)[A-Za-z0-9]+/.test(topFilter),
    );
    const objCount = nMatch ? Number(nMatch[1]) : 0;
    const firstOffset = firstMatch ? Number(firstMatch[1]) : -1;
    const decoded =
      !hasUnsupportedFilter && objCount > 0 && Number.isSafeInteger(firstOffset) && firstOffset >= 0
        ? readPdfStreamContent(latin, cleanDict, entry.streamStart, entry.streamEnd, budget)
        : null;
    if (!decoded || firstOffset > decoded.length) {
      budget.hitLimit = true;
      if (defStart > unreadableObjStmPos) unreadableObjStmPos = defStart;
      continue;
    }
    const trimmedHeader = decoded.slice(0, firstOffset).trim();
    const tokens = trimmedHeader ? trimmedHeader.split(/\s+/) : [];
    let indexValid = tokens.length === objCount * 2;
    const entries: Array<{ embObjNum: number; relOffset: number; order: number }> = [];
    if (indexValid) {
      for (let k = 0; k < objCount; k++) {
        const objTok = tokens[k * 2] ?? '';
        const offTok = tokens[k * 2 + 1] ?? '';
        if (!/^\d+$/.test(objTok) || !/^\d+$/.test(offTok)) {
          indexValid = false;
          break;
        }
        const embObjNum = Number(objTok);
        const relOffset = Number(offTok);
        if (!Number.isSafeInteger(embObjNum) || embObjNum <= 0 || !Number.isSafeInteger(relOffset) || relOffset < 0 || firstOffset + relOffset >= decoded.length) {
          indexValid = false;
          break;
        }
        entries.push({ embObjNum, relOffset, order: k });
      }
    }
    if (!indexValid) {
      budget.hitLimit = true;
      if (defStart > unreadableObjStmPos) unreadableObjStmPos = defStart;
      continue;
    }
    entries.sort((a, b) => (a.relOffset - b.relOffset) || (a.order - b.order));
    for (let k = 0; k < entries.length; k++) {
      const { embObjNum, relOffset } = entries[k]!;
      const startPos = firstOffset + relOffset;
      const endPos = k + 1 < entries.length ? firstOffset + entries[k + 1]!.relOffset : decoded.length;
      if (startPos > decoded.length || endPos < startPos) continue;
      const prevDefStart = latestDefStartByObjNum.get(embObjNum) ?? -1;
      if (defStart >= prevDefStart) {
        latestDefStartByObjNum.set(embObjNum, defStart);
        objHeaderByNum.set(embObjNum, decoded.slice(startPos, Math.min(decoded.length, endPos)));
        const prevStreamIdxs = byObjNum.get(embObjNum);
        if (prevStreamIdxs) {
          for (const prevIdx of prevStreamIdxs) supersededStreams[prevIdx] = 1;
          byObjNum.delete(embObjNum);
          formXObjectStreams.delete(embObjNum);
        }
      }
    }
  }
  if (unreadableObjStmPos >= 0) {
    for (const [objId, defPos] of latestDefStartByObjNum) {
      if (defPos < unreadableObjStmPos) {
        objHeaderByNum.delete(objId);
        const sIdxs = byObjNum.get(objId);
        if (sIdxs) {
          for (const sIdx of sIdxs) supersededStreams[sIdx] = 1;
          byObjNum.delete(objId);
          formXObjectStreams.delete(objId);
        }
      }
    }
  }

  // Also keep any parsedStreams whose `obj` header wasn't matched by `rawDefs` (e.g. truncated header) unless superseded
  parsedStreams.forEach((entry, idx) => {
    const cleanEntryDict = stripPdfCommentsAndStrings(entry.dict, true);
    if (/\/Subtype\s*\/Form\b|\/Type\s*\/ObjStm\b|\/Type\s*\/XRef\b/i.test(cleanEntryDict)) {
      nonContentStreamIdx[idx] = 1;
    }
    if (/\/Subtype\s*\/Form\b/i.test(cleanEntryDict)) isFormStream[idx] = 1;
    if (entry.objNum !== null && !latestDefStartByObjNum.has(entry.objNum)) {
      const prev = byObjNum.get(entry.objNum);
      if (prev) for (const p of prev) supersededStreams[p] = 1;
      byObjNum.set(entry.objNum, [idx]);
      if (/\/Subtype\s*\/Form\b/i.test(cleanEntryDict)) {
        formXObjectStreams.add(entry.objNum);
        isFormStream[idx] = 1;
      }
    }
  });

  const visitedStreams = new Uint8Array(parsedStreams.length);
  const orderedEntries: Array<{ streamIdx: number; xObjScope: XObjScope | null; fontScope: FontScope | null; pageId: number }> = [];
  // Cache immutable XObject/Font maps by referenced object ID OR scope-independent ownerTag (NOT ancestor invocation chains)
  const xObjMapByObjId = new Map<number, XObjMap | null>();
  const resXObjMapByObjId = new Map<number, XObjMap | null>();
  const ownXObjMapByOwnerTag = new Map<string, XObjMap | null>();
  const chainedScopeCache = new Map<string, XObjScope>();
  const fontMapByObjId = new Map<number, FontMap | null>();
  const resFontMapByObjId = new Map<number, FontMap | null>();
  const ownFontMapByOwnerTag = new Map<string, FontMap | null>();
  const chainedFontScopeCache = new Map<string, FontScope>();
  let nextScopeId = 1;
  let nextFontScopeId = 1;

  const parseFontDict = (dictBody: string): FontMap | null => {
    const trimmed = stripPdfCommentsAndStrings(dictBody, true).trim();
    const cleanBody =
      trimmed.startsWith('<<') && trimmed.endsWith('>>') ? trimmed.slice(2, -2) : trimmed;
    let map: FontMap | null = null;
    const isDelim = (ch: number) =>
      ch <= 0x20 || ch === 0x28 || ch === 0x29 || ch === 0x3c || ch === 0x3e || ch === 0x5b || ch === 0x5d || ch === 0x7b || ch === 0x7d || ch === 0x2f || ch === 0x25;
    let dictDepth = 0;
    let arrayDepth = 0;
    const n = cleanBody.length;
    for (let i = 0; i < n; i++) {
      const c = cleanBody.charCodeAt(i);
      if (c === 0x3c && cleanBody.charCodeAt(i + 1) === 0x3c) {
        dictDepth++;
        i++;
        continue;
      }
      if (c === 0x3e && cleanBody.charCodeAt(i + 1) === 0x3e) {
        if (dictDepth > 0) dictDepth--;
        i++;
        continue;
      }
      if (c === 0x5b) {
        arrayDepth++;
        continue;
      }
      if (c === 0x5d && arrayDepth > 0) {
        arrayDepth--;
        continue;
      }
      if (dictDepth === 0 && arrayDepth === 0 && c === 0x2f /* / */) {
        let nameEnd = i + 1;
        while (nameEnd < n && !isDelim(cleanBody.charCodeAt(nameEnd))) nameEnd++;
        if (nameEnd > i + 1) {
          const name = decodePdfName(cleanBody.slice(i + 1, nameEnd));
          let p = nameEnd;
          while (p < n && cleanBody.charCodeAt(p) <= 0x20) p++;
          if (cleanBody.charCodeAt(p) === 0x3c && cleanBody.charCodeAt(p + 1) === 0x3c) {
            const inlineDict = extractBalancedDictAt(cleanBody, p);
            if (inlineDict) {
              const toUniVal = extractTopLevelDictValue(inlineDict, '/ToUnicode');
              const toUniM = toUniVal ? /^\s*(\d+)\s+\d+\s+R\b/.exec(toUniVal) : null;
              if (toUniM) {
                if (!map) map = new Map();
                if (!map.has(name)) map.set(name, { toUnicodeStreamId: Number(toUniM[1]) });
              }
              i = p + inlineDict.length - 1;
              continue;
            }
          } else {
            const refM = /^(\d+)[ \t\r\n\f\x00]+\d+[ \t\r\n\f\x00]+R\b/.exec(cleanBody.slice(p));
            if (refM) {
              if (!map) map = new Map();
              if (!map.has(name)) map.set(name, { fontObjId: Number(refM[1]) });
              i = p + refM[0].length - 1;
              continue;
            }
          }
        }
        i = nameEnd - 1;
      }
    }
    return map;
  };
  const getIndirectFontMap = (fontDictObjId: number): FontMap | null => {
    if (fontMapByObjId.has(fontDictObjId)) return fontMapByObjId.get(fontDictObjId) ?? null;
    const body = objHeaderByNum.get(fontDictObjId);
    const parsed = body ? parseFontDict(body) : null;
    fontMapByObjId.set(fontDictObjId, parsed);
    return parsed;
  };
  const extractOwnFontMapFromContainer = (container: string): { map: FontMap | null; refTag: string } => {
    const cleanContainer = stripPdfCommentsAndStrings(container, true);
    const inlineFont = extractTopLevelPdfSubDict(cleanContainer, '/Font');
    if (inlineFont !== null) {
      const inner = inlineFont.startsWith('<<') && inlineFont.endsWith('>>') ? inlineFont.slice(2, -2) : inlineFont;
      return { map: parseFontDict(inner), refTag: 'inline' };
    }
    const fontTopVal = extractTopLevelDictValue(cleanContainer, '/Font');
    const indirectFont = fontTopVal ? /^\s*(\d+)\s+\d+\s+R\b/.exec(fontTopVal) : null;
    if (indirectFont) {
      const fontDictId = Number(indirectFont[1]);
      return { map: getIndirectFontMap(fontDictId), refTag: `font:${fontDictId}` };
    }
    return { map: null, refTag: '' };
  };
  const getIndirectResourcesFontMap = (resId: number): FontMap | null => {
    if (resFontMapByObjId.has(resId)) return resFontMapByObjId.get(resId) ?? null;
    const resObj = objHeaderByNum.get(resId);
    const parsed = resObj ? extractOwnFontMapFromContainer(resObj).map : null;
    resFontMapByObjId.set(resId, parsed);
    return parsed;
  };
  const linkFontScope = (scopeId: string, own: FontMap | null, parentScope: FontScope | null): FontScope | null => {
    if (!own || own.size === 0) return parentScope;
    const fullKey = parentScope ? `${parentScope.key}>${scopeId}` : scopeId;
    const cached = chainedFontScopeCache.get(fullKey);
    if (cached) return cached;
    const created: FontScope = { id: nextFontScopeId++, key: fullKey, own, parent: parentScope };
    chainedFontScopeCache.set(fullKey, created);
    return created;
  };
  const resolveFontScope = (ownerTag: string, resBody: string, parentScope: FontScope | null): FontScope | null => {
    const cleanRes = stripPdfCommentsAndStrings(resBody, true);
    const topResVal = extractTopLevelDictValue(cleanRes, '/Resources');
    if (!topResVal) return parentScope;
    const indirectRes = /^\s*(\d+)\s+\d+\s+R\b/.exec(topResVal);
    if (indirectRes) {
      const resId = Number(indirectRes[1]);
      return linkFontScope(`res:${resId}`, getIndirectResourcesFontMap(resId), parentScope);
    }
    if (ownFontMapByOwnerTag.has(ownerTag)) {
      return linkFontScope(ownerTag, ownFontMapByOwnerTag.get(ownerTag) ?? null, parentScope);
    }
    const inlineRes = extractTopLevelPdfSubDict(cleanRes, '/Resources');
    if (inlineRes !== null) {
      const { map, refTag } = extractOwnFontMapFromContainer(inlineRes);
      if (refTag === 'inline') {
        ownFontMapByOwnerTag.set(ownerTag, map);
        return linkFontScope(ownerTag, map, parentScope);
      }
      if (refTag) {
        return linkFontScope(refTag, map, parentScope);
      }
    }
    ownFontMapByOwnerTag.set(ownerTag, null);
    return parentScope;
  };

  const parseXObjDict = (dictBody: string): XObjMap | null => {
    const cleanBody = stripPdfCommentsAndStrings(dictBody, true);
    // Use PDF delimiter/whitespace set (NOT JS `\s`, which wrongly rejects 0xA0 UTF-8 name bytes like `你`)
    const nameRefRe = /\/([^\x00\t\n\f\r ()<>[\]{}/%]+)[ \t\r\n\f\x00]+(\d+)[ \t\r\n\f\x00]+\d+[ \t\r\n\f\x00]+R\b/g;
    let rm: RegExpExecArray | null;
    let map: XObjMap | null = null;
    while ((rm = nameRefRe.exec(cleanBody)) !== null) {
      const name = decodePdfName(rm[1]!);
      const refId = Number(rm[2]);
      if (!map) map = new Map();
      // Record both Form XObjects (refId) and Image/other XObjects (null) so local /Image overrides shadow parent /Form names
      if (!map.has(name)) map.set(name, formXObjectStreams.has(refId) ? refId : null);
    }
    return map;
  };
  const getIndirectXObjMap = (xObjId: number): XObjMap | null => {
    if (xObjMapByObjId.has(xObjId)) return xObjMapByObjId.get(xObjId) ?? null;
    const body = objHeaderByNum.get(xObjId);
    const parsed = body ? parseXObjDict(body) : null;
    xObjMapByObjId.set(xObjId, parsed);
    return parsed;
  };
  const extractOwnXObjMapFromContainer = (container: string): { map: XObjMap | null; refTag: string } => {
    const cleanContainer = stripPdfCommentsAndStrings(container, true);
    const inlineXObj = extractTopLevelPdfSubDict(cleanContainer, '/XObject');
    if (inlineXObj !== null) {
      const inner = inlineXObj.startsWith('<<') && inlineXObj.endsWith('>>') ? inlineXObj.slice(2, -2) : inlineXObj;
      return { map: parseXObjDict(inner), refTag: 'inline' };
    }
    const xObjTopVal = extractTopLevelDictValue(cleanContainer, '/XObject');
    const indirectXObj = xObjTopVal ? /^\s*(\d+)\s+\d+\s+R\b/.exec(xObjTopVal) : null;
    if (indirectXObj) {
      const xObjId = Number(indirectXObj[1]);
      return { map: getIndirectXObjMap(xObjId), refTag: `xobj:${xObjId}` };
    }
    return { map: null, refTag: '' };
  };
  const getIndirectResourcesXObjMap = (resId: number): XObjMap | null => {
    if (resXObjMapByObjId.has(resId)) return resXObjMapByObjId.get(resId) ?? null;
    const resObj = objHeaderByNum.get(resId);
    const parsed = resObj ? extractOwnXObjMapFromContainer(resObj).map : null;
    resXObjMapByObjId.set(resId, parsed);
    return parsed;
  };
  const linkScope = (scopeId: string, own: XObjMap | null, parentScope: XObjScope | null): XObjScope | null => {
    if (!own || own.size === 0) return parentScope;
    const fullKey = parentScope ? `${parentScope.key}>${scopeId}` : scopeId;
    const cached = chainedScopeCache.get(fullKey);
    if (cached) return cached;
    const created: XObjScope = { id: nextScopeId++, key: fullKey, own, parent: parentScope };
    chainedScopeCache.set(fullKey, created);
    return created;
  };
  const resolveXObjScope = (ownerTag: string, resBody: string, parentScope: XObjScope | null): XObjScope | null => {
    const cleanRes = stripPdfCommentsAndStrings(resBody, true);
    const topResVal = extractTopLevelDictValue(cleanRes, '/Resources');
    if (!topResVal) return parentScope;
    const indirectRes = /^\s*(\d+)\s+\d+\s+R\b/.exec(topResVal);
    if (indirectRes) {
      const resId = Number(indirectRes[1]);
      return linkScope(`res:${resId}`, getIndirectResourcesXObjMap(resId), parentScope);
    }
    if (ownXObjMapByOwnerTag.has(ownerTag)) {
      return linkScope(ownerTag, ownXObjMapByOwnerTag.get(ownerTag) ?? null, parentScope);
    }
    const inlineRes = extractTopLevelPdfSubDict(cleanRes, '/Resources');
    if (inlineRes !== null) {
      const { map, refTag } = extractOwnXObjMapFromContainer(inlineRes);
      if (refTag === 'inline') {
        ownXObjMapByOwnerTag.set(ownerTag, map);
        return linkScope(ownerTag, map, parentScope);
      }
      if (refTag) {
        return linkScope(refTag, map, parentScope);
      }
    }
    ownXObjMapByOwnerTag.set(ownerTag, null);
    return parentScope;
  };

  const pushStreamObj = (objId: number, xObjScope: XObjScope | null, fontScope: FontScope | null, pageId: number) => {
    for (const idx of byObjNum.get(objId) ?? []) {
      if (supersededStreams[idx]) continue;
      visitedStreams[idx] = 1;
      orderedEntries.push({ streamIdx: idx, xObjScope, fontScope, pageId });
    }
  };
  const pushRefsFromText = (txt: string, xObjScope: XObjScope | null, fontScope: FontScope | null, pageId: number) => {
    const refRe = /(\d+)\s+\d+\s+R\b/g;
    let rm: RegExpExecArray | null;
    while ((rm = refRe.exec(txt)) !== null) pushStreamObj(Number(rm[1]), xObjScope, fontScope, pageId);
  };
  const pushContentsFromHeader = (header: string, xObjScope: XObjScope | null, fontScope: FontScope | null, pageId: number) => {
    const cleanHeader = stripPdfCommentsAndStrings(header, true);
    const contentsVal = extractTopLevelDictValue(cleanHeader, '/Contents');
    if (!contentsVal) return;
    const trimmed = contentsVal.trimStart();
    if (trimmed.startsWith('[')) {
      const endArr = trimmed.indexOf(']');
      if (endArr >= 0) pushRefsFromText(trimmed.slice(1, endArr), xObjScope, fontScope, pageId);
      return;
    }
    const refMatch = /^(\d+)\s+\d+\s+R\b/.exec(trimmed);
    if (!refMatch) return;
    const targetId = Number(refMatch[1]);
    if (byObjNum.has(targetId)) pushStreamObj(targetId, xObjScope, fontScope, pageId);
    else {
      const indirectBody = objHeaderByNum.get(targetId);
      if (indirectBody) pushRefsFromText(stripPdfCommentsAndStrings(indirectBody, true), xObjScope, fontScope, pageId);
    }
  };

  // Walk latest /Catalog -> /Pages -> /Kids (with object-ID-cached /Resources & pre-decoded /ObjStm)
  const visitedPageNodes = new Set<number>();
  let sawMissingPageNode = false;
  const walkPageNode = (objId: number, inheritedScope: XObjScope | null, inheritedFontScope: FontScope | null) => {
    if (visitedPageNodes.has(objId)) return;
    visitedPageNodes.add(objId);
    const rawBody = objHeaderByNum.get(objId);
    if (!rawBody) {
      sawMissingPageNode = true;
      return;
    }
    const body = stripPdfCommentsAndStrings(rawBody, true);
    const nodeScope = resolveXObjScope(`obj:${objId}`, body, inheritedScope);
    const nodeFontScope = resolveFontScope(`obj:${objId}`, body, inheritedFontScope);
    const kidsVal = extractTopLevelDictValue(body, '/Kids');
    if (kidsVal) {
      const trimmedKids = kidsVal.trimStart();
      if (trimmedKids.startsWith('[')) {
        const endArr = trimmedKids.indexOf(']');
        if (endArr >= 0) {
          const refRe = /(\d+)\s+\d+\s+R\b/g;
          let rm: RegExpExecArray | null;
          while ((rm = refRe.exec(trimmedKids.slice(1, endArr))) !== null) {
            walkPageNode(Number(rm[1]), nodeScope, nodeFontScope);
          }
          return;
        }
      }
      const indirectKids = /^(\d+)\s+\d+\s+R\b/.exec(trimmedKids);
      if (indirectKids) {
        const kidsBody = objHeaderByNum.get(Number(indirectKids[1]));
        if (!kidsBody) {
          sawMissingPageNode = true;
          return;
        }
        const refRe = /(\d+)\s+\d+\s+R\b/g;
        let rm: RegExpExecArray | null;
        while ((rm = refRe.exec(stripPdfCommentsAndStrings(kidsBody, true))) !== null) {
          walkPageNode(Number(rm[1]), nodeScope, nodeFontScope);
        }
        return;
      }
    }
    if (extractTopLevelDictValue(body, '/Contents')) pushContentsFromHeader(body, nodeScope, nodeFontScope, objId);
  };

  const getFormXObjScope = (formIdx: number, parentScope: XObjScope | null) =>
    resolveXObjScope(`stream:${formIdx}`, stripPdfCommentsAndStrings(parsedStreams[formIdx]!.dict, true), parentScope);
  const getFormFontScope = (formIdx: number, parentScope: FontScope | null) =>
    resolveFontScope(`stream:${formIdx}`, stripPdfCommentsAndStrings(parsedStreams[formIdx]!.dict, true), parentScope);

  // Resolve /Catalog preferring latest top-level trailer/XRef /Root, then highest physical revision offset
  let catalogPagesId: number | null = null;
  let bestRootPos = -1;
  let bestRootCatalogId: number | null = null;
  for (const tr of trailerRoots) {
    if (tr.pos >= bestRootPos) {
      bestRootPos = tr.pos;
      bestRootCatalogId = tr.catalogId;
    }
  }
  for (const s of parsedStreams) {
    const cleanXref = stripPdfCommentsAndStrings(s.dict, true);
    if (/\/Type\s*\/XRef\b/.test(cleanXref)) {
      const rootSlice = extractTopLevelDictValue(cleanXref, '/Root');
      const rootM = rootSlice ? /^\s*(\d+)\s+\d+\s+R\b/.exec(rootSlice) : null;
      if (rootM && s.streamStart >= bestRootPos) {
        bestRootPos = s.streamStart;
        bestRootCatalogId = Number(rootM[1]);
      }
    }
  }
  if (bestRootCatalogId !== null) {
    const rootBody = objHeaderByNum.get(bestRootCatalogId);
    if (rootBody) {
      const cleanRoot = stripPdfCommentsAndStrings(rootBody, true);
      if (/\/Type\s*\/Catalog\b/.test(cleanRoot)) {
        const m = /\/Pages\s+(\d+)\s+\d+\s+R\b/.exec(cleanRoot);
        if (m) catalogPagesId = Number(m[1]);
      }
    }
  }
  if (catalogPagesId === null) {
    let bestCatalogDefStart = -1;
    for (const [objId, body] of objHeaderByNum) {
      const cleanBody = stripPdfCommentsAndStrings(body, true);
      if (/\/Type\s*\/Catalog\b/.test(cleanBody)) {
        const m = /\/Pages\s+(\d+)\s+\d+\s+R\b/.exec(cleanBody);
        const defPos = latestDefStartByObjNum.get(objId) ?? -1;
        if (m && defPos >= bestCatalogDefStart) {
          bestCatalogDefStart = defPos;
          catalogPagesId = Number(m[1]);
        }
      }
    }
  }
  if (catalogPagesId !== null && objHeaderByNum.has(catalogPagesId)) {
    walkPageNode(catalogPagesId, null, null);
    if (visitedPageNodes.size > 0 && !sawMissingPageNode) {
      return { orderedEntries, byObjNum, objHeaderByNum, supersededStreams, isFormStream, getFormXObjScope, getFormFontScope };
    }
  }

  let bestPagesId: number | null = null;
  let bestPagesDefStart = -1;
  for (const [objId, body] of objHeaderByNum) {
    if (/\/Type\s*\/Pages\b/.test(body) && !/\/Parent\b/.test(body)) {
      const defPos = latestDefStartByObjNum.get(objId) ?? -1;
      if (defPos >= bestPagesDefStart) {
        bestPagesDefStart = defPos;
        bestPagesId = objId;
      }
    }
  }
  if (bestPagesId === null) {
    for (const [objId, body] of objHeaderByNum) {
      if (/\/Type\s*\/Pages\b/.test(body)) {
        const defPos = latestDefStartByObjNum.get(objId) ?? -1;
        if (defPos >= bestPagesDefStart) {
          bestPagesDefStart = defPos;
          bestPagesId = objId;
        }
      }
    }
  }
  if (bestPagesId !== null && catalogPagesId === null) {
    walkPageNode(bestPagesId, null, null);
    if (visitedPageNodes.size > 0 && !sawMissingPageNode) {
      return { orderedEntries, byObjNum, objHeaderByNum, supersededStreams, isFormStream, getFormXObjScope, getFormFontScope };
    }
  }
  for (const [objId, body] of objHeaderByNum) {
    if (visitedPageNodes.has(objId)) continue;
    if (/\/Contents\b/.test(stripPdfCommentsAndStrings(body, true))) {
      pushContentsFromHeader(
        body,
        resolveXObjScope(`obj:${objId}`, body, null),
        resolveFontScope(`obj:${objId}`, body, null),
        objId,
      );
    }
  }
  // Last-resort fallback (malformed PDFs without page tree): remaining non-superseded content streams share fallback pageId -1 so split BT..ET pairs merge
  for (let idx = 0; idx < parsedStreams.length; idx++) {
    if (!visitedStreams[idx] && !supersededStreams[idx] && !nonContentStreamIdx[idx]) {
      orderedEntries.push({ streamIdx: idx, xObjScope: null, fontScope: null, pageId: -1 });
    }
  }
  return { orderedEntries, byObjNum, objHeaderByNum, supersededStreams, isFormStream, getFormXObjScope, getFormFontScope };
}

function extractPdfTextWithMeta(
  buf: Buffer,
  maxChars = 128 * 1024,
): { text: string; truncated: boolean } {
  const latin = buf.toString('latin1');
  const snippets: string[] = [];

  // 1) Parse PDF objects, trailers, and streams cleanly in one lexical O(N) top-level pass
  const { parsedStreams, rawDefs, trailerRoots } = scanPdfTopLevel(latin);

  const MAX_PDF_INFLATED_TOTAL_BYTES = 16 * 1024 * 1024;
  const inflateBudget: PdfInflateBudget = {
    remainingInflateBytes: MAX_PDF_INFLATED_TOTAL_BYTES,
    hitLimit: false,
    inflateLimitHit: false,
  };
  const plan = collectLogicalStreamOrder(latin, parsedStreams, rawDefs, trailerRoots, inflateBudget);
  let collectedChars = 0;
  const btState: { inBt: boolean; pendingBt: string; pendingDoName?: string } = { inBt: false, pendingBt: '' };

  const fontCMapCache = new Map<number, PdfToUnicodeCMap | null>();
  const toUnicodeCMapCache = new Map<number, PdfToUnicodeCMap | null>();
  const decodedStreamCache = new Map<number, string | null>();
  const getDecodedStream = (idx: number): string | null => {
    if (decodedStreamCache.has(idx)) return decodedStreamCache.get(idx) ?? null;
    const { dict, streamStart, streamEnd } = parsedStreams[idx]!;
    const cleanDict = stripPdfCommentsAndStrings(dict, true);
    const content = readPdfStreamContent(latin, cleanDict, streamStart, streamEnd, inflateBudget);
    decodedStreamCache.set(idx, content);
    return content;
  };
  const resolveToUnicodeStreamCMap = (toUniId: number): PdfToUnicodeCMap | null => {
    if (toUnicodeCMapCache.has(toUniId)) return toUnicodeCMapCache.get(toUniId) ?? null;
    let cmap: PdfToUnicodeCMap | null = null;
    for (const sIdx of plan.byObjNum.get(toUniId) ?? []) {
      if (plan.supersededStreams[sIdx]) continue;
      const cmapRaw = getDecodedStream(sIdx);
      if (cmapRaw) {
        cmap = parsePdfToUnicodeCMap(cmapRaw);
        if (cmap) break;
      }
    }
    toUnicodeCMapCache.set(toUniId, cmap);
    return cmap;
  };
  const resolveFontCMap = (entry: FontEntry): PdfToUnicodeCMap | null => {
    if (entry.toUnicodeStreamId !== undefined) {
      return resolveToUnicodeStreamCMap(entry.toUnicodeStreamId);
    }
    const fontObjId = entry.fontObjId;
    if (fontObjId === undefined) return null;
    if (fontCMapCache.has(fontObjId)) return fontCMapCache.get(fontObjId) ?? null;
    let cmap: PdfToUnicodeCMap | null = null;
    const fontBody = plan.objHeaderByNum.get(fontObjId);
    if (fontBody) {
      const cleanFont = stripPdfCommentsAndStrings(fontBody, true);
      const toUniVal = extractTopLevelDictValue(cleanFont, '/ToUnicode');
      const toUniMatch = toUniVal ? /^\s*(\d+)\s+\d+\s+R\b/.exec(toUniVal) : null;
      if (toUniMatch) {
        cmap = resolveToUnicodeStreamCMap(Number(toUniMatch[1]));
      }
    }
    fontCMapCache.set(fontObjId, cmap);
    return cmap;
  };

  const appendBlock = (block: string, fontCtx?: PdfTextFontContext): boolean => {
    const startIdx = snippets.length;
    collectPdfTextOperatorsFromBlock(block, snippets, fontCtx);
    for (let k = startIdx; k < snippets.length; k++) {
      const remaining = maxChars - collectedChars;
      if (remaining <= 0) {
        snippets.length = k;
        inflateBudget.hitLimit = true;
        return false;
      }
      const piece = snippets[k]!;
      if (piece.length > remaining) {
        snippets[k] = piece.slice(0, remaining);
        snippets.length = k + 1;
        collectedChars += remaining;
        inflateBudget.hitLimit = true;
        return false;
      }
      collectedChars += piece.length + (collectedChars > 0 ? 1 : 0);
    }
    return true;
  };

  const activeFormStreams = new Set<number>();
  const visitedLeafForms = new Set<number>();
  const visitedScopedForms = new Set<string>();
  const attemptedFormScopePairs = new Set<string>();
  const completedCapNoDepth = new Set<string>();
  const completedClippedExactDepth = new Set<string>();
  const emittedFormScopedText = new Set<string>();
  const formSegmentsCache = new Map<number, { segments: PdfContentSegment[]; doNames: string[] }>();
  const pageSegmentsCache = new Map<
    number,
    {
      emptyOnly: boolean;
      leadingDoEnd: number;
      segments: PdfContentSegment[];
      afterLeadingDo?: PdfContentSegment[];
      exitInBt: boolean;
      exitPendingDo?: string;
      exitAfterLeadingInBt?: boolean;
      exitAfterLeadingPendingDo?: string;
    }
  >();
  const matchLeadingDoToken = (content: string): { emptyOnly: boolean; leadingDoEnd: number } => {
    const isPdfDelim = (ch: number) =>
      ch <= 0x20 || ch === 0x28 || ch === 0x29 || ch === 0x3c || ch === 0x3e || ch === 0x5b || ch === 0x5d || ch === 0x7b || ch === 0x7d || ch === 0x2f || ch === 0x25;
    let lead = 0;
    while (lead < content.length) {
      const ch = content.charCodeAt(lead);
      if (ch <= 0x20) {
        lead++;
        continue;
      }
      if (ch === 0x25 /* % */) {
        while (lead < content.length && content.charCodeAt(lead) !== 0x0a && content.charCodeAt(lead) !== 0x0d) lead++;
        continue;
      }
      break;
    }
    if (lead >= content.length) return { emptyOnly: true, leadingDoEnd: -1 };
    if (content.startsWith('Do', lead) && (lead + 2 >= content.length || isPdfDelim(content.charCodeAt(lead + 2)))) {
      return { emptyOnly: false, leadingDoEnd: lead + 2 };
    }
    return { emptyOnly: false, leadingDoEnd: -1 };
  };
  const hasAnyFormDoCache = new Map<string, boolean>();
  const hasAnyFormDo = (formIdx: number, doNames: ReadonlyArray<string>, scope: XObjScope | null): boolean => {
    if (!scope || doNames.length === 0) return false;
    const key = `${formIdx}:${scope.id}`;
    const cached = hasAnyFormDoCache.get(key);
    if (cached !== undefined) return cached;
    let found = false;
    for (const dn of doNames) {
      const refObjId = lookupXObjScope(scope, dn);
      if (refObjId === null) continue;
      for (const fIdx of plan.byObjNum.get(refObjId) ?? []) {
        if (!plan.supersededStreams[fIdx] && plan.isFormStream[fIdx]) {
          found = true;
          break;
        }
      }
      if (found) break;
    }
    hasAnyFormDoCache.set(key, found);
    return found;
  };
  let totalFormVisits = 0;
  const MAX_FORM_VISITS = 8192;

  const getParsedFormSegments = (formIdx: number, emitDo: boolean): { segments: PdfContentSegment[]; doNames: string[] } => {
    const cacheKey = emitDo ? formIdx : -formIdx - 1;
    const cached = formSegmentsCache.get(cacheKey);
    if (cached) return cached;
    const content = getDecodedStream(formIdx);
    if (content === null) {
      const empty = { segments: [], doNames: [] };
      formSegmentsCache.set(cacheKey, empty);
      return empty;
    }
    const segments = extractPdfContentSegments(content, { inBt: false }, emitDo);
    const doNameSet = new Set<string>();
    for (const seg of segments) {
      if (seg.kind === 'do') doNameSet.add(seg.name);
    }
    const parsed = { segments, doNames: [...doNameSet] };
    formSegmentsCache.set(cacheKey, parsed);
    return parsed;
  };

  const computeEffectiveSubtreeKey = (
    rootFormIdx: number,
    rootFormScope: XObjScope | null,
    rootDepth: number,
  ): { status: 'ok'; key: string } | { status: 'cap' } | { status: 'depth' } => {
    if (rootDepth >= 8) return { status: 'depth' };
    const parts: string[] = [];
    const seen = new Set<string>();
    const stack: Array<{ fIdx: number; fScope: XObjScope | null; d: number }> = [{ fIdx: rootFormIdx, fScope: rootFormScope, d: rootDepth }];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      if (cur.fScope === null) continue;
      if (cur.d >= 8) {
        if (hasAnyFormDo(cur.fIdx, getParsedFormSegments(cur.fIdx, true).doNames, cur.fScope)) return { status: 'depth' };
        continue;
      }
      const visitTag = `${cur.fIdx}:${cur.fScope.id}:${cur.d}`;
      if (seen.has(visitTag)) continue;
      seen.add(visitTag);
      const parsedCur = getParsedFormSegments(cur.fIdx, true);
      for (const dn of parsedCur.doNames) {
        if (parts.length >= 2048) return { status: 'cap' };
        const refObj = lookupXObjScope(cur.fScope, dn);
        parts.push(`${cur.fIdx}.${dn}=${refObj ?? ''}`);
        if (refObj !== null) {
          for (const nextFormIdx of plan.byObjNum.get(refObj) ?? []) {
            if (!plan.supersededStreams[nextFormIdx] && plan.isFormStream[nextFormIdx]) {
              stack.push({ fIdx: nextFormIdx, fScope: plan.getFormXObjScope(nextFormIdx, cur.fScope), d: cur.d + 1 });
            }
          }
        }
      }
    }
    return { status: 'ok', key: `${rootFormIdx}|${parts.join(',')}` };
  };

  const processStream = (
    idx: number,
    xObjScope: XObjScope | null,
    fontScope: FontScope | null,
    depth: number,
    isForm: boolean,
  ): { ok: boolean; depthClipped: boolean } => {
    const fontCtx: PdfTextFontContext = {
      currentFont: undefined,
      getCMap: (fontName) => {
        const entry = lookupFontScope(fontScope, fontName);
        return entry ? resolveFontCMap(entry) : null;
      },
    };
    if (collectedChars >= maxChars) {
      inflateBudget.hitLimit = true;
      return { ok: false, depthClipped: false };
    }
    const emitDo = depth < 8 && xObjScope !== null;
    let depthClipped = false;
    let segments: PdfContentSegment[];
    if (isForm) {
      if (!emitDo && depth >= 8 && hasAnyFormDo(idx, getParsedFormSegments(idx, true).doNames, xObjScope)) {
        inflateBudget.hitLimit = true;
        depthClipped = true;
      }
      const parsedForm = getParsedFormSegments(idx, emitDo);
      if (parsedForm.segments.length === 0) return { ok: true, depthClipped };
      segments = parsedForm.segments;
    } else if (!btState.inBt && !btState.pendingBt) {
      const cacheKey = emitDo ? idx : -idx - 1;
      let cachedPage = pageSegmentsCache.get(cacheKey);
      if (!cachedPage) {
        const content = getDecodedStream(idx);
        if (content === null) return { ok: !inflateBudget.inflateLimitHit, depthClipped: false };
        const leadInfo = matchLeadingDoToken(content);
        const plainState: { inBt: boolean; pendingDoName?: string } = { inBt: false };
        const segs = extractPdfContentSegments(content, plainState, emitDo);
        let afterSegs: PdfContentSegment[] | undefined;
        let afterState: { inBt: boolean; pendingDoName?: string } | undefined;
        if (leadInfo.leadingDoEnd > 0) {
          afterState = { inBt: false };
          afterSegs = extractPdfContentSegments(content.slice(leadInfo.leadingDoEnd), afterState, emitDo);
        }
        cachedPage = {
          emptyOnly: leadInfo.emptyOnly,
          leadingDoEnd: leadInfo.leadingDoEnd,
          segments: segs,
          ...(afterSegs ? { afterLeadingDo: afterSegs } : {}),
          exitInBt: plainState.inBt,
          ...(plainState.pendingDoName ? { exitPendingDo: plainState.pendingDoName } : {}),
          ...(afterState ? { exitAfterLeadingInBt: afterState.inBt } : {}),
          ...(afterState?.pendingDoName ? { exitAfterLeadingPendingDo: afterState.pendingDoName } : {}),
        };
        pageSegmentsCache.set(cacheKey, cachedPage);
      }
      if (btState.pendingDoName) {
        if (cachedPage.emptyOnly) {
          segments = [];
        } else if (cachedPage.leadingDoEnd > 0 && !cachedPage.exitAfterLeadingInBt) {
          segments = emitDo
            ? [{ kind: 'do', name: btState.pendingDoName }, ...(cachedPage.afterLeadingDo ?? [])]
            : (cachedPage.afterLeadingDo ?? []);
          btState.pendingDoName = cachedPage.exitAfterLeadingPendingDo;
        } else if (cachedPage.leadingDoEnd < 0 && !cachedPage.exitInBt) {
          segments = cachedPage.segments;
          btState.pendingDoName = cachedPage.exitPendingDo;
        } else {
          const content = getDecodedStream(idx);
          if (content === null) return { ok: !inflateBudget.inflateLimitHit, depthClipped: false };
          segments = extractPdfContentSegments(content, btState, emitDo);
        }
      } else if (!cachedPage.exitInBt) {
        segments = cachedPage.segments;
        if (cachedPage.exitPendingDo) btState.pendingDoName = cachedPage.exitPendingDo;
      } else {
        const content = getDecodedStream(idx);
        if (content === null) return { ok: !inflateBudget.inflateLimitHit, depthClipped: false };
        segments = extractPdfContentSegments(content, btState, emitDo);
      }
    } else {
      const content = getDecodedStream(idx);
      if (content === null) return { ok: !inflateBudget.inflateLimitHit, depthClipped: false };
      segments = extractPdfContentSegments(content, btState, emitDo);
    }
    for (const seg of segments) {
      if (seg.kind === 'bt') {
        if (isForm) {
          const directKey = `${idx}:${xObjScope?.id ?? 0}:${fontScope?.id ?? 0}`;
          if (!emittedFormScopedText.has(directKey) && !appendBlock(seg.block, fontCtx)) return { ok: false, depthClipped };
        } else if (!seg.closed) {
          btState.pendingBt = btState.pendingBt ? `${btState.pendingBt}\n${seg.block}` : seg.block;
        } else {
          const fullBlock = btState.pendingBt ? `${btState.pendingBt}\n${seg.block}` : seg.block;
          btState.pendingBt = '';
          if (!appendBlock(fullBlock, fontCtx)) return { ok: false, depthClipped };
        }
      } else {
        const refObjId = lookupXObjScope(xObjScope, seg.name);
        if (refObjId === null) continue;
        const callerScopeId = xObjScope?.id ?? 0;
        for (const formIdx of plan.byObjNum.get(refObjId) ?? []) {
          if (plan.supersededStreams[formIdx] || activeFormStreams.has(formIdx) || visitedLeafForms.has(formIdx)) continue;
          const pairKey = `${formIdx}:${callerScopeId}:${depth + 1 >= 8 ? 1 : 0}`;
          const capKey = `${formIdx}:${callerScopeId}`;
          const exactDepthKey = `${formIdx}:${callerScopeId}:d${depth + 1}`;
          if (attemptedFormScopePairs.has(pairKey) || completedCapNoDepth.has(capKey)) {
            continue;
          }
          if (completedClippedExactDepth.has(exactDepthKey)) {
            depthClipped = true;
            continue;
          }
          if (!plan.isFormStream[formIdx]) {
            attemptedFormScopePairs.add(pairKey);
            continue;
          }
          const formScope = plan.getFormXObjScope(formIdx, xObjScope);
          const formFontScope = plan.getFormFontScope(formIdx, fontScope);
          const canRecurse = depth + 1 < 8 && formScope !== null;
          const childParsed = getParsedFormSegments(formIdx, canRecurse);
          let clipMode: 'none' | 'cap' | 'depth' = 'none';
          const isLeafAtCurDepth =
            childParsed.doNames.length === 0 &&
            (canRecurse || !hasAnyFormDo(formIdx, getParsedFormSegments(formIdx, true).doNames, formScope));
          if (isLeafAtCurDepth) {
            attemptedFormScopePairs.add(pairKey);
            // Only globally cache a Form as a leaf when `canRecurse` proved it has zero `/Do` ops in its stream (not image-only under a single caller scope at depth >= 8).
            if (canRecurse) visitedLeafForms.add(formIdx);
          } else {
            const subKeyRes = computeEffectiveSubtreeKey(formIdx, formScope, depth + 1);
            if (subKeyRes.status === 'ok') {
              attemptedFormScopePairs.add(pairKey);
              if (visitedScopedForms.has(subKeyRes.key)) continue;
              visitedScopedForms.add(subKeyRes.key);
            } else {
              clipMode = subKeyRes.status;
            }
          }
          if (totalFormVisits >= MAX_FORM_VISITS) {
            inflateBudget.hitLimit = true;
            return { ok: false, depthClipped };
          }
          totalFormVisits++;
          activeFormStreams.add(formIdx);
          let childRes: { ok: boolean; depthClipped: boolean } = { ok: true, depthClipped: false };
          try {
            childRes = processStream(formIdx, formScope, formFontScope, depth + 1, true);
          } finally {
            activeFormStreams.delete(formIdx);
          }
          if (childRes.depthClipped) depthClipped = true;
          if (childRes.ok) {
            if (clipMode === 'cap' && !childRes.depthClipped) {
              completedCapNoDepth.add(capKey);
            } else if (clipMode === 'cap' || clipMode === 'depth') {
              completedClippedExactDepth.add(exactDepthKey);
              depthClipped = true;
            }
          }
          if (!childRes.ok) return { ok: false, depthClipped };
        }
      }
    }
    if (isForm) emittedFormScopedText.add(`${idx}:${xObjScope?.id ?? 0}:${fontScope?.id ?? 0}`);
    return { ok: true, depthClipped };
  };

  let lastPageId: number | null = null;
  for (const { streamIdx, xObjScope, fontScope, pageId } of plan.orderedEntries) {
    if (lastPageId !== null && lastPageId !== pageId) {
      if (btState.pendingBt) {
        if (!appendBlock(btState.pendingBt)) break;
        btState.pendingBt = '';
      }
      btState.inBt = false;
      btState.pendingDoName = undefined;
    }
    lastPageId = pageId;
    if (!processStream(streamIdx, xObjScope, fontScope, 0, false).ok) break;
  }
  if (btState.pendingBt) {
    appendBlock(btState.pendingBt);
    btState.pendingBt = '';
  }

  // 2) Only scan uncompressed top-level BT..ET blocks when no object streams existed at all
  if (snippets.length === 0 && parsedStreams.length === 0) {
    for (const seg of extractPdfContentSegments(latin, btState, false)) {
      if (seg.kind === 'bt' && !appendBlock(seg.block)) break;
    }
  }
  const rawJoined = snippets.join('\n');
  if (!isPrintableExtractedText(rawJoined)) {
    return { text: '', truncated: snippets.length === 0 && inflateBudget.hitLimit };
  }
  const truncated = inflateBudget.hitLimit || rawJoined.length > maxChars;
  const trimmed = (rawJoined.length > maxChars ? rawJoined.slice(0, maxChars) : rawJoined).trim();
  return { text: trimmed, truncated };
}

export function extractPdfText(buf: Buffer): string {
  return extractPdfTextWithMeta(buf).text;
}

export function isRichDocumentExtension(extOrFilename: string): boolean {
  const ext = normalizeExtensionInput(extOrFilename);
  return ext === '.docx' || ext === '.xlsx' || ext === '.pptx' || ext === '.pdf';
}

export function extractDocumentText(buf: Buffer, filenameOrMime: string): { kind: 'text' | 'empty'; text: string; truncated: boolean } | null {
  const lower = filenameOrMime.toLowerCase();
  const maxChars = 128 * 1024;
  let text = '';
  let truncated = false;
  try {
    if (lower.endsWith('.docx') || lower.includes('wordprocessingml')) {
      text = extractDocxText(buf);
    } else if (lower.endsWith('.xlsx') || lower.includes('spreadsheetml')) {
      text = extractXlsxText(buf);
    } else if (lower.endsWith('.pptx') || lower.includes('presentationml')) {
      text = extractPptxText(buf);
    } else if (lower.endsWith('.pdf') || lower === 'application/pdf') {
      const pdfRes = extractPdfTextWithMeta(buf, maxChars);
      text = pdfRes.text;
      truncated = pdfRes.truncated;
    } else {
      return null;
    }
  } catch {
    return { kind: 'empty', text: '', truncated: false };
  }
  if (text.length > maxChars) {
    truncated = true;
    text = text.slice(0, maxChars);
  }
  return {
    kind: text.trim().length > 0 ? 'text' : 'empty',
    text,
    truncated,
  };
}
