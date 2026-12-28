import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const hostRoot = fileURLToPath(new URL('../', import.meta.url));
const cache = path.join(hostRoot, 'benchmarks/.cache');
fs.mkdirSync(cache, { recursive: true });
const scratch = fs.mkdtempSync(path.join(cache, 'arch-'));
const outfile = scratch + '.mjs';

try {
  // Keep the in-process Host and any temporary storage away from the user's profile.
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('ROKBOT_')) delete process.env[key];
  }
  Object.assign(process.env, {
    HOME: scratch, USERPROFILE: scratch, TMPDIR: scratch, TMP: scratch, TEMP: scratch,
    ROKBOT_DEMO_LLM: '1', ROKBOT_DATA_DIR: scratch,
  });
  await build({
    entryPoints: [path.join(hostRoot, 'benchmarks/arch-bench.ts')],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    packages: 'external',
  });
  const { main } = await import(pathToFileURL(outfile).href);
  await main(hostRoot, scratch, process.argv.slice(2).filter((arg) => arg !== '--'));
} finally {
  fs.rmSync(outfile, { force: true });
  fs.rmSync(scratch, { recursive: true, force: true });
}
