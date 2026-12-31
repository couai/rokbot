import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('../', import.meta.url));
const cache = path.join(root, 'benchmarks/.cache');
fs.mkdirSync(cache, { recursive: true });
const scratch = fs.mkdtempSync(path.join(cache, 'competitor-'));
try {
  // Split dynamic imports so that the Host is first loaded under a disposable HOME.
  await build({
    entryPoints: [path.join(root, 'benchmarks/competitor/main.ts')],
    outdir: scratch,
    outExtension: { '.js': '.mjs' },
    bundle: true,
    splitting: true,
    platform: 'node',
    format: 'esm',
    packages: 'external',
  });
  const { main } = await import(pathToFileURL(path.join(scratch, 'main.mjs')).href);
  process.exitCode = await main(root, scratch, process.argv.slice(2).filter(arg => arg !== '--'));
} finally {
  try {
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    // Ignore transient ENOTEMPTY from detached background child clones during scratch cleanup.
  }
}
