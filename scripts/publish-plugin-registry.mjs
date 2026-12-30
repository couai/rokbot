#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const pluginsDir = path.join(repoRoot, 'plugins');
const pluginDirs = ['agy-remote-desktop', 'coding-workbench-desktop', 'agent-notes', 'rokbot-schedule'];
const registryOutPath = path.join(pluginsDir, 'registry.json');
const bundleOutDir = path.join(pluginsDir, 'bundles');

const BUCKET = 'rokbot-updates';
const PUBLIC_BASE = 'https://updates.rokbot.cosfoc.com';

function collectFiles(rootDir, curDir = rootDir, acc = []) {
  for (const name of readdirSync(curDir)) {
    if (name === '.DS_Store' || name === '.install-meta.json' || name === 'node_modules') continue;
    const full = path.join(curDir, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      collectFiles(rootDir, full, acc);
    } else if (st.isFile()) {
      const rel = path.relative(rootDir, full).split(path.sep).join('/');
      const content = readFileSync(full, 'utf8');
      acc.push({ path: rel, encoding: 'utf8', content });
    }
  }
  return acc.sort((a, b) => a.path.localeCompare(b.path));
}

mkdirSync(bundleOutDir, { recursive: true });
const registryPlugins = [];
const uploads = [];

for (const dirName of pluginDirs) {
  const pluginDir = path.join(pluginsDir, dirName);
  const manifest = JSON.parse(readFileSync(path.join(pluginDir, 'rokbot-plugin.json'), 'utf8'));
  const bundleFileName = `${manifest.id}-${manifest.version}.json`;
  const bundleOutPath = path.join(bundleOutDir, bundleFileName);
  const files = collectFiles(pluginDir);

  // Safety guard: never publish any real AGY fixed-domain key.
  for (const f of files) {
    if (f.content.includes('fixed-domain-key') && !f.content.includes("path.join('workspace', 'agy-remote', 'fixed-domain-key.txt')")) {
      throw new Error(`Refusing to publish suspicious reference to fixed-domain-key in ${dirName}/${f.path}`);
    }
    if (/[?&]k=[A-Za-z0-9_-]{8,}/.test(f.content)) {
      throw new Error(`Refusing to publish hardcoded query key in ${dirName}/${f.path}`);
    }
  }

  const bundleJson = JSON.stringify({ manifest, files }, null, 2);
  const sha256 = createHash('sha256').update(bundleJson).digest('hex');
  writeFileSync(bundleOutPath, bundleJson);
  console.log(`Generated ${bundleOutPath} (sha256=${sha256})`);

  registryPlugins.push({
    id: manifest.id,
    name: manifest.name,
    description: manifest.description,
    version: manifest.version,
    author: manifest.author,
    category: manifest.category,
    tags: manifest.tags,
    icon: manifest.icon,
    experimental: Boolean(manifest.experimental),
    builtin: false,
    hasUi: Boolean(manifest.ui?.entry),
    platforms: manifest.platforms,
    bundleUrl: `${PUBLIC_BASE}/plugins/bundles/${bundleFileName}`,
    sha256,
    bundle: {
      manifest,
      files,
    },
  });
  uploads.push({
    local: bundleOutPath,
    remote: `plugins/bundles/${bundleFileName}`,
  });
}

const registry = {
  schemaVersion: 1,
  registryName: 'RokBot Extensions Registry',
  updatedAt: new Date().toISOString(),
  plugins: registryPlugins,
};

writeFileSync(registryOutPath, JSON.stringify(registry, null, 2));
console.log(`Generated ${registryOutPath} (${registryPlugins.length} plugins)`);

if (process.argv.includes('--upload')) {
  uploads.push({
    local: registryOutPath,
    remote: 'plugins/registry.json',
  });
  for (const item of uploads) {
    console.log(`Uploading ${item.remote} to R2 bucket ${BUCKET}...`);
    execFileSync(
      'wrangler',
      [
        'r2',
        'object',
        'put',
        `${BUCKET}/${item.remote}`,
        '--file',
        item.local,
        '--content-type',
        'application/json; charset=utf-8',
        '--cache-control',
        'public, max-age=60',
        '--remote',
      ],
      { stdio: 'inherit', timeout: 60_000 },
    );
  }
  console.log(`Published: ${PUBLIC_BASE}/plugins/registry.json`);
}
