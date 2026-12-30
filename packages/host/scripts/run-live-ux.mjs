import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const entry = path.join(pkgRoot, 'benchmarks/live-ux-eval.ts');
const outFile = path.join(pkgRoot, 'benchmarks/.cache/live-ux-eval.mjs');

fs.mkdirSync(path.dirname(outFile), { recursive: true });

try {
  await esbuild.build({
    entryPoints: [entry],
    outfile: outFile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    packages: 'external',
    sourcemap: false,
    logLevel: 'silent',
  });
} catch {
  console.error('[LIVE-UX] BUILD_FAILED');
  process.exit(1);
}

const forwardedArgs = process.argv.slice(2);
const cleanArgs = forwardedArgs[0] === '--' ? forwardedArgs.slice(1) : forwardedArgs;

const child = spawn(process.execPath, [outFile, ...cleanArgs], {
  cwd: pkgRoot,
  stdio: 'inherit',
  env: process.env,
});

child.on('error', () => {
  console.error('[LIVE-UX] SPAWN_FAILED');
  process.exit(1);
});

const forwardSignal = (sig) => {
  if (child.exitCode === null && child.signalCode === null) {
    try {
      child.kill(sig);
    } catch {
      // ignore
    }
  }
};
process.on('SIGINT', () => forwardSignal('SIGINT'));
process.on('SIGTERM', () => forwardSignal('SIGTERM'));

child.on('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  process.exit(code ?? 1);
});
