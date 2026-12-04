import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, access } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { transformToEnglish } from './generate-en.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const siteDir = resolve(root, 'site');
const readSite = (rel) => readFile(resolve(siteDir, rel), 'utf8');

function extractJsonLd(html) {
  const m = /<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(html);
  assert.ok(m, 'Missing JSON-LD script block');
  return JSON.parse(m[1]);
}

function assertExistsInSite(urlPath) {
  const clean = urlPath.split('?')[0].split('#')[0];
  const rel = clean.startsWith('/') ? clean.slice(1) : clean;
  return access(resolve(siteDir, rel));
}

test('site/index.html has complete SEO, hreflang, llms.txt, and Schema.org @graph', async () => {
  const html = await readSite('index.html');

  // Single h1
  const h1Matches = html.match(/<h1\b/g) || [];
  assert.equal(h1Matches.length, 1, 'index.html should contain exactly one <h1>');

  // Head meta & links
  assert.match(html, /<html lang="zh-CN" data-lang="zh">/);
  assert.match(html, /<title>RokBot · 私有自托管 AI Bot 团队、云电脑与六端原生客户端<\/title>/);
  assert.match(html, /<meta name="description" content="[^"]{80,}">/);
  assert.match(html, /<meta name="robots" content="index, follow, max-snippet:-1, max-image-preview:large, max-video-preview:-1">/);
  assert.match(html, /<link rel="canonical" href="https:\/\/rokbot\.cosfoc\.com\/">/);
  assert.match(html, /<link rel="alternate" hreflang="zh-CN" href="https:\/\/rokbot\.cosfoc\.com\/">/);
  assert.match(html, /<link rel="alternate" hreflang="en" href="https:\/\/rokbot\.cosfoc\.com\/en\/">/);
  assert.match(html, /<link rel="alternate" hreflang="x-default" href="https:\/\/rokbot\.cosfoc\.com\/">/);
  assert.match(html, /<link rel="alternate" type="text\/plain" title="LLMs\.txt" href="https:\/\/rokbot\.cosfoc\.com\/llms\.txt">/);
  assert.match(html, /<link rel="alternate" type="text\/plain" title="LLMs Full Documentation" href="https:\/\/rokbot\.cosfoc\.com\/llms-full\.txt">/);
  assert.match(html, /<link rel="manifest" href="\/site\.webmanifest">/);

  // JSON-LD @graph completeness
  const ld = extractJsonLd(html);
  assert.equal(ld['@context'], 'https://schema.org');
  assert.ok(Array.isArray(ld['@graph']));
  const types = new Set(ld['@graph'].map((node) => node['@type']));
  for (const required of ['WebSite', 'Organization', 'WebPage', 'SoftwareApplication', 'VideoObject', 'HowTo', 'FAQPage']) {
    assert.ok(types.has(required), `Missing ${required} in JSON-LD @graph`);
  }

  // FAQPage count matches visible .faq-card count
  const faqNode = ld['@graph'].find((n) => n['@type'] === 'FAQPage');
  const faqCards = html.match(/class="faq-card\b/g) || [];
  assert.equal(faqNode.mainEntity.length, 10);
  assert.equal(faqCards.length, 10);

  // Gallery counts match section copy (14 phone + 14 desktop = 28)
  assert.equal((html.match(/<figure class="phone-card">/g) || []).length, 14);
  assert.equal((html.match(/<figure class="desktop-card\b/g) || []).length, 14);
  assert.equal((html.match(/data-cat="desktop"/g) || []).length, 4);
  assert.equal((html.match(/data-cat="admin"/g) || []).length, 10);

  // Comparison table present
  assert.match(html, /class="compare-table"/);
});

test('site/en/index.html is in sync with site/index.html and contains pure English SEO metadata', async () => {
  const [zhHtml, enHtml] = await Promise.all([readSite('index.html'), readSite('en/index.html')]);
  assert.equal(enHtml, transformToEnglish(zhHtml), 'site/en/index.html is out of sync; run generate-en.mjs');

  assert.match(enHtml, /<html lang="en" data-lang="en" data-page="en">/);
  assert.equal((enHtml.match(/<h1\b/g) || []).length, 1);
  assert.equal((enHtml.match(/<span lang="zh">/g) || []).length, 0, 'en/index.html must not contain <span lang="zh">');
  assert.match(enHtml, /<link rel="canonical" href="https:\/\/rokbot\.cosfoc\.com\/en\/">/);
  assert.match(enHtml, /<meta property="og:locale" content="en_US">/);

  const title = /<title>([^<]*)<\/title>/.exec(enHtml)?.[1] || '';
  const desc = /<meta name="description" content="([^"]*)">/.exec(enHtml)?.[1] || '';
  const ogTitle = /<meta property="og:title" content="([^"]*)">/.exec(enHtml)?.[1] || '';
  const ogDesc = /<meta property="og:description" content="([^"]*)">/.exec(enHtml)?.[1] || '';
  for (const field of [title, desc, ogTitle, ogDesc]) {
    assert.ok(!/[\u4e00-\u9fff]/.test(field), `Unexpected CJK character in English meta: ${field}`);
  }

  const ld = extractJsonLd(enHtml);
  const webpage = ld['@graph'].find((n) => n['@type'] === 'WebPage');
  const faq = ld['@graph'].find((n) => n['@type'] === 'FAQPage');
  assert.equal(webpage.inLanguage, 'en');
  assert.equal(faq.mainEntity.length, 10);
  assert.ok(!/[\u4e00-\u9fff]/.test(JSON.stringify(faq)), 'English FAQPage JSON-LD must not contain CJK characters');
});

test('all local asset references in index.html and en/index.html exist under site/', async () => {
  for (const page of ['index.html', 'en/index.html']) {
    const html = await readSite(page);
    const matches = html.matchAll(/(?:src|href|data-lightbox-src|data-mp4|data-poster|data-teaser)="(\/[^"#?]+(?:\?[^"]*)?)"/g);
    const checked = new Set();
    for (const m of matches) {
      const path = m[1];
      if (path === '/' || path === '/en/') continue;
      if (checked.has(path)) continue;
      checked.add(path);
      await assert.doesNotReject(() => assertExistsInSite(path), `Missing asset referenced in ${page}: ${path}`);
    }
    assert.ok(checked.size > 20, `Expected >20 local asset references in ${page}`);
  }
});

test('robots.txt, sitemap.xml, llms.txt, llms-full.txt, _headers, site.webmanifest, and 404.html are valid', async () => {
  const [robots, sitemap, llms, llmsFull, headers, manifestRaw, notFound] = await Promise.all([
    readSite('robots.txt'),
    readSite('sitemap.xml'),
    readSite('llms.txt'),
    readSite('llms-full.txt'),
    readSite('_headers'),
    readSite('site.webmanifest'),
    readSite('404.html'),
  ]);

  for (const ua of ['Googlebot', 'Bingbot', 'OAI-SearchBot', 'ChatGPT-User', 'GPTBot', 'ClaudeBot', 'PerplexityBot', 'DeepSeekBot']) {
    assert.match(robots, new RegExp(`User-agent: ${ua}`));
  }
  assert.match(robots, /^Sitemap: https:\/\/rokbot\.cosfoc\.com\/sitemap\.xml$/m);

  assert.match(sitemap, /<loc>https:\/\/rokbot\.cosfoc\.com\/<\/loc>/);
  assert.match(sitemap, /<loc>https:\/\/rokbot\.cosfoc\.com\/en\/<\/loc>/);
  assert.match(sitemap, /hreflang="zh-CN"/);
  assert.match(sitemap, /hreflang="en"/);
  assert.match(sitemap, /hreflang="x-default"/);
  for (const imgMatch of sitemap.matchAll(/<image:loc>https:\/\/rokbot\.cosfoc\.com(\/[^<]+)<\/image:loc>/g)) {
    await assert.doesNotReject(() => assertExistsInSite(imgMatch[1]), `Missing sitemap image: ${imgMatch[1]}`);
  }

  assert.match(llms, /^# RokBot/m);
  assert.match(llms, /https:\/\/rokbot\.cosfoc\.com\/llms-full\.txt/);
  assert.match(llms, /https:\/\/rokbot\.cosfoc\.com\/en\//);
  assert.ok(llmsFull.length > 4000, 'llms-full.txt should contain comprehensive technical reference');
  assert.match(llmsFull, /RokBot Noncommercial License 1\.0/);
  assert.match(llmsFull, /2C4G|2 cores/);
  assert.match(llmsFull, /4C8G|4 cores/);

  assert.match(headers, /Content-Security-Policy:/);
  assert.match(headers, /rel="llms-txt"/);
  assert.match(headers, /\/llms\.txt[\s\S]*Content-Type: text\/plain; charset=utf-8/);
  assert.match(headers, /\/sitemap\.xml[\s\S]*Content-Type: application\/xml; charset=utf-8/);
  assert.match(headers, /\/site\.webmanifest[\s\S]*Content-Type: application\/manifest\+json; charset=utf-8/);
  assert.match(headers, /\/404\.html[\s\S]*X-Robots-Tag: noindex, follow/);

  const manifest = JSON.parse(manifestRaw);
  assert.equal(manifest.name, 'RokBot');
  for (const icon of manifest.icons) {
    await assert.doesNotReject(() => assertExistsInSite(icon.src), `Missing manifest icon: ${icon.src}`);
  }

  assert.match(notFound, /<meta name="robots" content="noindex, follow">/);
});
