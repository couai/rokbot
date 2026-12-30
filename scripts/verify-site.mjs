#!/usr/bin/env node
/**
 * Verifies official website (site/) integrity, size limits, zero legacy patch references,
 * and per-locale README screenshot isolation.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(SCRIPT_DIR, '..');
const SITE_DIR = path.join(REPO, 'site');
const MAX_CF_FILE_BYTES = 25 * 1024 * 1024;

const FORBIDDEN_SITE_PATTERNS = [
  /patchers\/patch\.mjs/i,
  /\.patch\.json/i,
  /deploy\.py\s+doctor/i,
  /Grok Bot\s*补丁/i,
  /1\.7\.5/,
  /1\.27\.0-rokbot/i,
  /rokbot-patches-v/i,
];

const FORBIDDEN_LEAKED_MODEL_PATTERNS = [
  /gpt-6\.3-astra/i,
  /auto\/deepseek-v4\.1-flash/i,
];

const ALLOWED_COSFOC_ORIGINS = new Set([
  'https://rokbot.cosfoc.com',
  'http://rokbot.cosfoc.com',
  'https://updates.rokbot.cosfoc.com',
  'http://updates.rokbot.cosfoc.com',
]);

const PRIVATE_GATEWAY_URL_PATTERNS = [
  /https?:\/\/(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3})(?::\d+)?/i,
  /https?:\/\/[a-z0-9.-]+\.(?:local|internal|lan|home|corp|intranet)(?::\d+)?\b/i,
];

function checkPublicDocPrivacy(file, content, { checkPrivateUrls = true } = {}) {
  const rel = path.relative(REPO, file);
  for (const pat of FORBIDDEN_LEAKED_MODEL_PATTERNS) {
    if (pat.test(content)) {
      errors.push(`Forbidden private model identifier (${pat}) found in ${rel}`);
    }
  }
  for (const m of content.matchAll(/https?:\/\/([a-z0-9.-]+\.)?cosfoc\.com/gi)) {
    if (!ALLOWED_COSFOC_ORIGINS.has(m[0].toLowerCase())) {
      errors.push(`Forbidden private gateway domain (${m[0]}) found in ${rel}`);
    }
  }
  if (checkPrivateUrls) {
    for (const pat of PRIVATE_GATEWAY_URL_PATTERNS) {
      if (pat.test(content)) {
        errors.push(`Forbidden private/internal gateway URL (${pat}) found in ${rel}`);
      }
    }
  }
}

const errors = [];

function walkFiles(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(p));
    else if (entry.isFile()) out.push(p);
  }
  return out;
}

function resolveSiteRef(ref, htmlFile) {
  if (!ref || ref.startsWith('http://') || ref.startsWith('https://') || ref.startsWith('mailto:') || ref.startsWith('data:') || ref.startsWith('#') || ref.startsWith('javascript:')) {
    return null;
  }
  const clean = ref.split('#')[0].split('?')[0];
  if (!clean) return null;
  let target;
  if (clean.startsWith('/')) {
    target = path.join(SITE_DIR, clean.slice(1));
  } else {
    target = path.resolve(path.dirname(htmlFile), clean);
  }
  if (clean.endsWith('/')) {
    return path.join(target, 'index.html');
  }
  if (fs.existsSync(target) && fs.statSync(target).isDirectory()) {
    return path.join(target, 'index.html');
  }
  return target;
}

// 1. Verify site files & size limits
const siteFiles = walkFiles(SITE_DIR);
if (siteFiles.length === 0) {
  errors.push('site/ directory is missing or empty.');
}
for (const file of siteFiles) {
  const st = fs.statSync(file);
  if (st.size >= MAX_CF_FILE_BYTES) {
    errors.push(`File exceeds Cloudflare Pages 25 MiB limit (${(st.size / 1048576).toFixed(2)} MiB): ${path.relative(REPO, file)}`);
  }
}

// 2. Verify HTML links, assets & zero forbidden legacy patch references
const htmlFiles = [
  path.join(SITE_DIR, 'index.html'),
  path.join(SITE_DIR, 'en/index.html'),
  path.join(SITE_DIR, 'changelog/index.html'),
  path.join(SITE_DIR, 'en/changelog/index.html'),
  path.join(SITE_DIR, 'blog/index.html'),
  path.join(SITE_DIR, 'en/blog/index.html'),
  path.join(SITE_DIR, 'blog/7-agent-runtime-patterns/index.html'),
  path.join(SITE_DIR, 'en/blog/7-agent-runtime-patterns/index.html'),
  path.join(SITE_DIR, '404.html'),
];

for (const htmlFile of htmlFiles) {
  if (!fs.existsSync(htmlFile)) {
    errors.push(`Missing required site HTML file: ${path.relative(REPO, htmlFile)}`);
    continue;
  }
  const content = fs.readFileSync(htmlFile, 'utf8');
  for (const pat of FORBIDDEN_SITE_PATTERNS) {
    if (pat.test(content)) {
      errors.push(`Forbidden legacy reference (${pat}) found in ${path.relative(REPO, htmlFile)}`);
    }
  }
  checkPublicDocPrivacy(htmlFile, content, { checkPrivateUrls: true });
  const attrRe = /(?:src|href|poster|srcset)=["']([^"']+)["']/gi;
  let m;
  while ((m = attrRe.exec(content)) !== null) {
    const raw = m[1].trim();
    const parts = m[0].toLowerCase().startsWith('srcset')
      ? raw.split(',').map((s) => s.trim().split(/\s+/)[0])
      : [raw];
    for (const part of parts) {
      const resolved = resolveSiteRef(part, htmlFile);
      if (resolved && !fs.existsSync(resolved)) {
        errors.push(`Broken reference "${part}" in ${path.relative(REPO, htmlFile)} -> missing ${path.relative(REPO, resolved)}`);
      }
    }
  }
}

// Also scan site JS/CSS/txt for legacy patterns & leaked endpoints/models
for (const file of siteFiles) {
  if (!/\.(js|css|txt|xml|webmanifest)$/i.test(file)) continue;
  const content = fs.readFileSync(file, 'utf8');
  for (const pat of FORBIDDEN_SITE_PATTERNS) {
    if (pat.test(content)) {
      errors.push(`Forbidden legacy reference (${pat}) found in ${path.relative(REPO, file)}`);
    }
  }
  const isDemoBundle = path.relative(REPO, file).startsWith(`site${path.sep}demo${path.sep}assets${path.sep}`);
  checkPublicDocPrivacy(file, content, { checkPrivateUrls: !isDemoBundle });
}

// 3. Verify all 5 READMEs use their own localized screenshot directory and all images exist
const readmeExpectations = [
  { file: 'README.md', locale: 'en' },
  { file: 'README.zh-CN.md', locale: 'zh-CN' },
  { file: 'README.zh-TW.md', locale: 'zh-TW' },
  { file: 'README.ja.md', locale: 'ja' },
  { file: 'README.ko.md', locale: 'ko' },
];

for (const { file, locale } of readmeExpectations) {
  const full = path.join(REPO, file);
  if (!fs.existsSync(full)) {
    errors.push(`Missing README: ${file}`);
    continue;
  }
  const content = fs.readFileSync(full, 'utf8');
  checkPublicDocPrivacy(full, content, { checkPrivateUrls: true });
  const expectedPrefix = `docs/assets/screenshots/${locale}/`;
  const requiredShots = [
    'banner-light.png',
    'banner-dark.png',
    'desktop-chat.webp',
    'mobile-chat.webp',
    'mobile-workspace.webp',
    'canvas-share.webp',
    'usage-analytics.webp',
    'plugins-marketplace.webp',
  ];
  for (const shot of requiredShots) {
    const rel = `${expectedPrefix}${shot}`;
    if (!content.includes(rel)) {
      errors.push(`${file} does not reference its localized screenshot: ${rel}`);
    }
    if (!fs.existsSync(path.join(REPO, rel))) {
      errors.push(`Missing screenshot file on disk: ${rel}`);
    }
  }
  const imgRe = /(?:src|srcset)=["']([^"']+)["']/gi;
  let m;
  while ((m = imgRe.exec(content)) !== null) {
    const target = m[1].trim();
    if (target.startsWith('http://') || target.startsWith('https://')) continue;
    const resolved = path.join(REPO, target);
    if (!fs.existsSync(resolved)) {
      errors.push(`Broken local media reference "${target}" in ${file}`);
    }
    if (target.startsWith('docs/assets/screenshots/') && !target.startsWith(expectedPrefix)) {
      errors.push(`${file} references another locale's screenshot: ${target}`);
    }
  }
}

// 4. Verify competitor benchmark & verification docs contain no leaked private endpoints or model IDs
const benchDocDir = path.join(REPO, 'packages/host/benchmarks/competitor');
for (const file of walkFiles(benchDocDir)) {
  if (!file.endsWith('.md')) continue;
  checkPublicDocPrivacy(file, fs.readFileSync(file, 'utf8'), { checkPrivateUrls: true });
}
const roundVerificationDoc = path.join(REPO, 'docs/round-13-host-verification.md');
if (fs.existsSync(roundVerificationDoc)) {
  checkPublicDocPrivacy(roundVerificationDoc, fs.readFileSync(roundVerificationDoc, 'utf8'), { checkPrivateUrls: true });
}

if (errors.length > 0) {
  console.error('Site/README verification failed:');
  for (const e of errors) console.error('  -', e);
  process.exit(1);
}

console.log(`Site & README verification passed (${siteFiles.length} site files, 5 localized READMEs, 0 errors).`);
