import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { PdfContext } from '@vmprint/context-pdf';
import { VMPrintEngine, loadDocument, type DocumentIR, type DocumentInput } from '@vmprint/engine';
import LocalFontManager from '@vmprint/local-fonts';
import { transmute } from '@vmprint/mkd-academic';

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
  engine: 'vmprint';
}

const CJK_RE = /[\u3000-\u303f\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]/;

const CANDIDATE_CJK_FONTS: Array<{ path: string; family: string; name: string }> = [
  // Env override handled first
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

const PAGE_DIMENSIONS_PT: Record<VmprintPageSize, { width: number; height: number }> = {
  A4: { width: 595.28, height: 841.89 },
  LETTER: { width: 612, height: 792 },
  A5: { width: 419.53, height: 595.28 },
};

function createFontManagerWithCjk(needsCjk: boolean): { fontManager: LocalFontManager; cjkFont: { path: string; family: string; name: string } | null } {
  const fontManager = new LocalFontManager();
  if (!needsCjk) {
    return { fontManager, cjkFont: null };
  }
  // @vmprint/local-fonts already bundles Noto Sans SC (fallback: true) & Noto Serif SC in LOCAL_FONT_REGISTRY
  // and caches them locally on first use. When a system CJK font exists we still report it cleanly.
  const localCjk = discoverCjkFont();
  return {
    fontManager,
    cjkFont: {
      path: localCjk?.path ?? 'assets/fonts/NotoSansSC/NotoSansSC-Regular.ttf',
      family: 'Noto Sans SC',
      name: 'Noto Sans SC',
    },
  };
}

function applyPresetAndLayout(
  doc: DocumentInput,
  params: { preset?: VmprintPreset; pageSize?: VmprintPageSize; margins?: VmprintMargins; title?: string; cjkFamily?: string | null },
): DocumentInput {
  const preset: VmprintPreset = params.preset ?? 'report';
  const pageSizeKey: VmprintPageSize = params.pageSize ?? 'A4';
  const dims = PAGE_DIMENSIONS_PT[pageSizeKey] ?? PAGE_DIMENSIONS_PT.A4;

  const existingLayout = (doc.layout ?? {}) as Record<string, unknown>;
  const existingMargins = (existingLayout.margins ?? {}) as Record<string, number>;
  const defaultMargins =
    preset === 'academic'
      ? { top: 64, right: 60, bottom: 64, left: 60 }
      : preset === 'clean'
        ? { top: 48, right: 48, bottom: 48, left: 48 }
        : { top: 54, right: 50, bottom: 54, left: 50 };

  const layout: Record<string, unknown> = {
    ...existingLayout,
    pageSize: pageSizeKey === 'LETTER' ? 'LETTER' : dims,
    margins: {
      top: params.margins?.top ?? existingMargins.top ?? defaultMargins.top,
      right: params.margins?.right ?? existingMargins.right ?? defaultMargins.right,
      bottom: params.margins?.bottom ?? existingMargins.bottom ?? defaultMargins.bottom,
      left: params.margins?.left ?? existingMargins.left ?? defaultMargins.left,
    },
  };

  const styles = { ...((doc.styles ?? {}) as Record<string, Record<string, unknown>>) };
  const fontFamilyOverride = params.cjkFamily ?? undefined;

  if (fontFamilyOverride) {
    for (const key of Object.keys(styles)) {
      const styleObj = styles[key];
      if (!styleObj || typeof styleObj !== 'object') continue;
      if (key === 'code-block' || key === 'inline-code') continue;
      styles[key] = { ...styleObj, fontFamily: fontFamilyOverride };
    }
    if (layout.fontFamily === undefined || typeof layout.fontFamily === 'string') {
      layout.fontFamily = fontFamilyOverride;
    }
  }

  if (preset === 'report') {
    styles.paragraph = { ...(styles.paragraph ?? {}), fontSize: 10.5, lineHeight: 1.5, marginBottom: 8, color: '#1f2937' };
    styles['heading-1'] = { ...(styles['heading-1'] ?? {}), fontSize: 20, fontWeight: 700, color: '#111827', marginBottom: 14 };
    styles['heading-2'] = { ...(styles['heading-2'] ?? {}), fontSize: 14, fontWeight: 700, color: '#1d4ed8', marginTop: 16, marginBottom: 8 };
    styles['heading-3'] = { ...(styles['heading-3'] ?? {}), fontSize: 11.5, fontWeight: 700, fontStyle: 'normal', color: '#1f2937', marginTop: 10, marginBottom: 5 };
  } else if (preset === 'clean') {
    styles.paragraph = { ...(styles.paragraph ?? {}), fontSize: 10, lineHeight: 1.45, marginBottom: 6, color: '#111827' };
    styles['heading-1'] = { ...(styles['heading-1'] ?? {}), fontSize: 18, fontWeight: 700, color: '#111827', marginBottom: 10 };
    styles['heading-2'] = { ...(styles['heading-2'] ?? {}), fontSize: 13, fontWeight: 700, color: '#374151', marginTop: 12, marginBottom: 6 };
  }

  const nextDoc: DocumentInput = {
    ...doc,
    layout: layout as DocumentInput['layout'],
    styles: styles as DocumentInput['styles'],
  };

  // Ensure header/footer elements also use CJK font if CJK text appears
  if (fontFamilyOverride && nextDoc.header && typeof nextDoc.header === 'object') {
    const rawHeader = JSON.stringify(nextDoc.header).replace(/"fontFamily":"Caladea"/g, `"fontFamily":"${fontFamilyOverride}"`);
    nextDoc.header = JSON.parse(rawHeader) as DocumentInput['header'];
  }
  if (fontFamilyOverride && nextDoc.footer && typeof nextDoc.footer === 'object') {
    const rawFooter = JSON.stringify(nextDoc.footer).replace(/"fontFamily":"Caladea"/g, `"fontFamily":"${fontFamilyOverride}"`);
    nextDoc.footer = JSON.parse(rawFooter) as DocumentInput['footer'];
  }

  return nextDoc;
}

/**
 * Compiles Markdown or structured VMPrint JSON into a publication-grade vector PDF
 * entirely in-process using the Apache-2.0 VMPrint engine (no headless browser required).
 */
export async function compileVmprintPdf(params: CompileVmprintPdfParams): Promise<CompileVmprintPdfResult> {
  const hasJson = params.documentJson !== undefined && params.documentJson !== null && String(params.documentJson).trim() !== '';
  const hasMarkdown = typeof params.markdown === 'string' && params.markdown.trim().length > 0;
  if (!hasJson && !hasMarkdown) {
    throw new Error('Either markdown or documentJson is required for render_pdf');
  }

  const rawTextSample = hasJson
    ? typeof params.documentJson === 'string'
      ? params.documentJson
      : JSON.stringify(params.documentJson)
    : params.markdown!;
  const needsCjk = CJK_RE.test(rawTextSample) || CJK_RE.test(params.title ?? '');
  const { fontManager, cjkFont } = createFontManagerWithCjk(needsCjk);

  let docIR: DocumentIR;
  if (hasJson) {
    const parsedJson =
      typeof params.documentJson === 'string'
        ? (JSON.parse(params.documentJson) as DocumentInput)
        : (params.documentJson! as unknown as DocumentInput);
    const rawLayout = (parsedJson.layout ?? {}) as Record<string, unknown>;
    const withDefaults: DocumentInput = {
      ...parsedJson,
      documentVersion: parsedJson.documentVersion ?? '1.1',
      styles: parsedJson.styles ?? {},
      layout: {
        pageSize: 'A4',
        margins: { top: 48, right: 48, bottom: 48, left: 48 },
        fontFamily: cjkFont?.family ?? 'Arimo',
        fontSize: 10.5,
        lineHeight: 1.45,
        ...rawLayout,
      } as DocumentInput['layout'],
    };
    const patched =
      params.pageSize || params.margins || params.title || cjkFont
        ? applyPresetAndLayout(withDefaults, {
            preset: params.preset,
            pageSize: params.pageSize,
            margins: params.margins,
            title: params.title,
            cjkFamily: cjkFont?.family ?? null,
          })
        : withDefaults;
    docIR = loadDocument(patched, 'document.json');
  } else {
    let md = params.markdown!.trim();
    if (params.title && !md.startsWith('# ')) {
      md = `# ${params.title.trim()}\n\n${md}`;
    }
    const transmuted = transmute(md) as unknown as DocumentInput;
    const patched = applyPresetAndLayout(transmuted, {
      preset: params.preset,
      pageSize: params.pageSize,
      margins: params.margins,
      title: params.title,
      cjkFamily: cjkFont?.family ?? null,
    });
    docIR = loadDocument(patched, 'document.json');
  }

  const engine = new VMPrintEngine(docIR, fontManager);
  const pages = await engine.layout();
  const pageCount = Array.isArray(pages) ? pages.length : 0;
  const pageSize = engine.info.pageSize;

  const chunks: Buffer[] = [];
  const pass = new PassThrough();
  pass.on('data', (c: Buffer | Uint8Array) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
  const donePromise = new Promise<void>((resolve, reject) => {
    pass.on('end', resolve);
    pass.on('error', reject);
  });

  const context = new PdfContext({
    size: [pageSize.width, pageSize.height],
    margins: { top: 0, right: 0, bottom: 0, left: 0 },
    autoFirstPage: false,
    bufferPages: false,
  });
  context.pipe(pass as unknown as Parameters<PdfContext['pipe']>[0]);
  await engine.render(context);
  context.end();
  await donePromise;

  const buffer = Buffer.concat(chunks);
  if (params.outputPath) {
    fs.mkdirSync(path.dirname(params.outputPath), { recursive: true });
    fs.writeFileSync(params.outputPath, buffer);
  }

  return {
    buffer,
    pageCount,
    byteLength: buffer.length,
    usedCjkFont: cjkFont?.name ?? null,
    engine: 'vmprint',
  };
}
