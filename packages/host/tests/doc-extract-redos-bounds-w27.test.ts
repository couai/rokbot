import { describe, expect, it } from 'vitest';
import {
  extractDocumentText,
  extractDocxText,
  extractPdfText,
  extractPptxText,
  extractXlsxText,
} from '../src/util/doc-extract.js';
import { buildZipBuffer } from '../src/util/zip.js';

describe('Wave 27A: doc-extract linear O(N) scanning & ReDoS bounds', () => {
  describe('performance bounds on 50,000 unclosed tokens (< 150ms)', () => {
    it('handles 50,000 unclosed <w:p>, <w:p >, <w:tab >, and <w:t> in DOCX within budget', () => {
      const payloads = [
        '<w:p>'.repeat(50_000),
        '<w:p '.repeat(50_000),
        '<w:tab '.repeat(50_000),
        `<w:p>${'<w:t>'.repeat(50_000)}</w:p>`,
        `<w:p><w:t>${'&#x0'.repeat(50_000)}</w:t></w:p>`,
      ];
      for (const xml of payloads) {
        const zip = buildZipBuffer([{ name: 'word/document.xml', data: xml }]);
        const t0 = performance.now();
        const res = extractDocumentText(zip, 'adversarial.docx');
        const elapsedMs = performance.now() - t0;
        expect(res).not.toBeNull();
        expect(elapsedMs).toBeLessThan(150);
      }
    });

    it('handles 50,000 unclosed <a:p>, <a:p >, <a:br >, and <a:t> in PPTX within budget', () => {
      const payloads = [
        '<a:p>'.repeat(50_000),
        '<a:p '.repeat(50_000),
        '<a:br '.repeat(50_000),
        `<a:p>${'<a:t>'.repeat(50_000)}</a:p>`,
      ];
      for (const xml of payloads) {
        const zip = buildZipBuffer([{ name: 'ppt/slides/slide1.xml', data: xml }]);
        const t0 = performance.now();
        const res = extractDocumentText(zip, 'adversarial.pptx');
        const elapsedMs = performance.now() - t0;
        expect(res).not.toBeNull();
        expect(elapsedMs).toBeLessThan(150);
      }
    });

    it('handles 50,000 unclosed <si>, <t>, <row>, <c>, and <v> in XLSX within budget', () => {
      const sstPayloads = [
        '<si>'.repeat(50_000),
        `<si>${'<t>'.repeat(50_000)}</si>`,
      ];
      for (const sstXml of sstPayloads) {
        const zip = buildZipBuffer([
          { name: 'xl/sharedStrings.xml', data: sstXml },
          { name: 'xl/worksheets/sheet1.xml', data: '<worksheet><sheetData><row><c><v>1</v></c></row></sheetData></worksheet>' },
        ]);
        const t0 = performance.now();
        const res = extractDocumentText(zip, 'adversarial-sst.xlsx');
        const elapsedMs = performance.now() - t0;
        expect(res?.text).toContain('1');
        expect(elapsedMs).toBeLessThan(150);
      }

      const sheetPayloads = [
        '<c>'.repeat(50_000),
        '<c '.repeat(50_000),
        '<row>'.repeat(50_000),
        `<row><c>${'<v>'.repeat(50_000)}</c></row>`,
        `<row><c t="inlineStr">${'<t>'.repeat(50_000)}</c></row>`,
      ];
      for (const sheetXml of sheetPayloads) {
        const zip = buildZipBuffer([{ name: 'xl/worksheets/sheet1.xml', data: sheetXml }]);
        const t0 = performance.now();
        const res = extractDocumentText(zip, 'adversarial-sheet.xlsx');
        const elapsedMs = performance.now() - t0;
        expect(res).not.toBeNull();
        expect(elapsedMs).toBeLessThan(150);
      }
    });

    it('handles 50,000 unclosed PDF "BI " tokens (without ID, with trailing ID, and "BI ID " without EI) within budget', () => {
      const streamPayloads = [
        'BI '.repeat(50_000),
        `${'BI '.repeat(50_000)} ID `,
        'BI ID '.repeat(50_000),
      ];
      for (const streamBody of streamPayloads) {
        const pdf = Buffer.from(
          `%PDF-1.4\n1 0 obj << /Length ${streamBody.length} >> stream\n${streamBody}\nendstream endobj\n%%EOF`,
          'latin1',
        );
        const t0 = performance.now();
        const res = extractDocumentText(pdf, 'adversarial-bi.pdf');
        const elapsedMs = performance.now() - t0;
        expect(res?.kind).toBe('empty');
        expect(elapsedMs).toBeLessThan(150);
      }
    });

    it('handles 50,000 unclosed CMap sections and bfRange brackets in PDF ToUnicode within budget', () => {
      const cmapBody = [
        'begincodespacerange '.repeat(50_000),
        'beginbfchar '.repeat(50_000),
        `beginbfrange ${'<01> <02> ['.repeat(25_000)} endbfrange`,
      ].join('\n');
      const stream = 'BT /F1 12 Tf (Hello) Tj ET';
      const pdf = Buffer.from(
        [
          '%PDF-1.4',
          '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
          '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
          '3 0 obj << /Type /Page /Parent 2 0 R /Resources << /Font << /F1 << /Type /Font /Subtype /Type0 /ToUnicode 5 0 R >> >> >> /Contents 4 0 R >> endobj',
          `4 0 obj << /Length ${stream.length} >> stream\n${stream}\nendstream endobj`,
          `5 0 obj << /Length ${cmapBody.length} >> stream\n${cmapBody}\nendstream endobj`,
          '%%EOF',
        ].join('\n'),
        'latin1',
      );
      const t0 = performance.now();
      const text = extractPdfText(pdf);
      const elapsedMs = performance.now() - t0;
      expect(text).toContain('Hello');
      expect(elapsedMs).toBeLessThan(150);
    });
  });

  describe('exact valid extraction equivalence', () => {
    it('extracts DOCX self-closing tags, quoted attributes with > and />, tabs/breaks, entities, and ignores <w:pPr>/<w:tbl>', () => {
      const docXml = [
        '<w:document><w:body>',
        '<w:p w:rsid="1" w:expr="a > b" w:slash=\'x/>y\'>',
        '  <w:pPr><w:pStyle w:val="Heading1"/></w:pPr>',
        '  <w:r><w:t xml:space="preserve">Alpha &amp; </w:t><w:tab w:val="left"/><w:t>Beta &lt;1&gt;</w:t><w:br w:type="textWrapping"/><w:t>Gamma &#65;&#x42;</w:t></w:r>',
        '</w:p>',
        '<w:p/>',
        '<w:p><w:r><w:t/><w:t>Second &quot;Para&quot; &apos;OK&apos;</w:t></w:r></w:p>',
        '</w:body></w:document>',
      ].join('');
      const headerXml = '<w:hdr><w:p><w:r><w:t>HeaderText</w:t></w:r></w:p></w:hdr>';
      const zip = buildZipBuffer([
        { name: 'word/header1.xml', data: headerXml },
        { name: 'word/document.xml', data: docXml },
      ]);

      const extracted = extractDocxText(zip);
      expect(extracted).toBe('Alpha & \tBeta <1>\nGamma AB\nSecond "Para" \'OK\'\n\nHeaderText');

      // Fallback when no <w:p> exists: <w:pPr> must NOT match <w:p>, so stray <w:t> is still extracted
      const noParaZip = buildZipBuffer([
        { name: 'word/document.xml', data: '<w:document><w:pPr><w:t>FallbackText</w:t></w:pPr></w:document>' },
      ]);
      expect(extractDocxText(noParaZip)).toBe('FallbackText');

      // Truncation metadata preserved
      const metaRes = extractDocumentText(zip, 'sample.docx');
      expect(metaRes).toEqual({
        kind: 'text',
        text: 'Alpha & \tBeta <1>\nGamma AB\nSecond "Para" \'OK\'\n\nHeaderText',
        truncated: false,
      });
    });

    it('extracts XLSX sharedStrings, rich inlineStr, self-closing cells, quoted > attrs, and ignores <col>/<rowPr>', () => {
      const sstXml = [
        '<sst>',
        '<si><t>Plain &amp; Header</t></si>',
        '<si><r><rPr><b/></rPr><t>Rich</t></r><r><t xml:space="preserve"> Text</t></r></si>',
        '<si/>',
        '</sst>',
      ].join('');
      const sheet1Xml = [
        '<worksheet><cols><col min="1" max="1"/></cols><sheetData>',
        '<row r="1" custom="x>y"><rowPr/>',
        '  <c r="A1" t="s"><v>0</v></c>',
        '  <c r="B1"/>',
        '  <c r="C1" custom="1>2" t="s"><v>1</v></c>',
        '  <c r="D1" t=\'inlineStr\'><is><t>In</t><t>line &gt; 0</t></is></c>',
        '  <c r="E1"><v>99.5</v></c>',
        '</row>',
        '<row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v/></c></row>',
        '</sheetData></worksheet>',
      ].join('');
      const zip = buildZipBuffer([
        { name: 'xl/sharedStrings.xml', data: sstXml },
        { name: 'xl/worksheets/sheet1.xml', data: sheet1Xml },
      ]);

      const text = extractXlsxText(zip);
      expect(text).toBe('# sheet1\nPlain & Header\t\tRich Text\tInline > 0\t99.5');

      const docRes = extractDocumentText(zip, 'book.xlsx');
      expect(docRes).toEqual({
        kind: 'text',
        text: '# sheet1\nPlain & Header\t\tRich Text\tInline > 0\t99.5',
        truncated: false,
      });
    });

    it('extracts PPTX slides, notes, <a:br/>, quoted > attrs, and ignores <a:pPr>/<a:txBody>', () => {
      const slide1 = [
        '<p:sld><p:cSld><p:spTree><p:sp><p:txBody>',
        '<a:p algn="l" custom="a>b"><a:pPr lvl="0"/><a:r><a:t>Title</a:t><a:br/><a:t>Subtitle &amp; More</a:t></a:r></a:p>',
        '<a:p/>',
        '<a:p><a:r><a:t/><a:t>Bullet 1</a:t></a:r></a:p>',
        '</p:txBody></p:sp></p:spTree></p:cSld></p:sld>',
      ].join('');
      const rels1 = '<Relationships><Relationship Target="../notesSlides/notesSlide1.xml"/></Relationships>';
      const notes1 = '<p:notes><a:p><a:r><a:t>Speaker Note</a:t></a:r></a:p></p:notes>';
      const unlinkedNotes2 = '<p:notes><a:p><a:r><a:t>Extra Note</a:t></a:r></a:p></p:notes>';

      const zip = buildZipBuffer([
        { name: 'ppt/slides/slide1.xml', data: slide1 },
        { name: 'ppt/slides/_rels/slide1.xml.rels', data: rels1 },
        { name: 'ppt/notesSlides/notesSlide1.xml', data: notes1 },
        { name: 'ppt/notesSlides/notesSlide2.xml', data: unlinkedNotes2 },
      ]);

      const text = extractPptxText(zip);
      expect(text).toBe('## Slide 1\nTitle\nSubtitle & More\nBullet 1\n[Notes]\nSpeaker Note\n\n## Notes\nExtra Note');
    });

    it('skips valid PDF inline images (BI ... ID ... EI) without swallowing adjacent BT..ET and handles malformed BI safely', () => {
      const validInlineImgStream = [
        'BT (Before Image) Tj ET',
        'BI /W 2 /H 2 /BPC 8 /CS /G /ID 1 ID \x00\xff BT (Fake Inside Image) Tj ET \nEI',
        'BT (Middle Text) Tj ET',
        'BI /W 1 /H 1 ID\r\n\x12\x34\r\nEI\r\nBT (After CRLF Image) Tj ET',
      ].join('\n');
      const validPdf = Buffer.from(
        `%PDF-1.4\n1 0 obj << /Length ${validInlineImgStream.length} >> stream\n${validInlineImgStream}\nendstream endobj\n%%EOF`,
        'latin1',
      );
      const validText = extractPdfText(validPdf);
      expect(validText).toBe('Before Image\nMiddle Text\nAfter CRLF Image');
      expect(validText).not.toContain('Fake Inside Image');

      // Malformed BI without ID or without EI still allows following BT..ET extraction
      const malformedStream = [
        'BI /W 2 /H 2',
        'BT (Recovered After No ID) Tj ET',
        'BI /W 1 /H 1 ID rawdata_without_ei',
        'BT (Recovered After No EI) Tj ET',
      ].join('\n');
      const malformedPdf = Buffer.from(
        `%PDF-1.4\n1 0 obj << /Length ${malformedStream.length} >> stream\n${malformedStream}\nendstream endobj\n%%EOF`,
        'latin1',
      );
      expect(extractPdfText(malformedPdf)).toBe('Recovered After No ID\nRecovered After No EI');

      // Inline image ending at exact EOF (`EI` with no trailing newline)
      const eofImgStream = 'BT (Keep) Tj ET\nBI /W 1 ID x EI';
      const eofPdf = Buffer.from(
        `%PDF-1.4\n1 0 obj << /Length ${eofImgStream.length} >> stream\n${eofImgStream}\nendstream endobj\n%%EOF`,
        'latin1',
      );
      expect(extractPdfText(eofPdf)).toBe('Keep');
    });
  });
});
