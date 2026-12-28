import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const entry = path.join(pkgRoot, 'benchmarks/cli.ts');
const outFile = path.join(pkgRoot, 'benchmarks/.cache/cli.mjs');

fs.mkdirSync(path.dirname(outFile), { recursive: true });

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

const forwardedArgs = process.argv.slice(2);
const cleanArgs = forwardedArgs[0] === '--' ? forwardedArgs.slice(1) : forwardedArgs;

const child = spawn(process.execPath, [outFile, ...cleanArgs], {
  cwd: pkgRoot,
  stdio: 'inherit',
  env: process.env,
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
