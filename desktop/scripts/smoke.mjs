import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const electronBin = require('electron');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const smokeProfile = path.join(root, '.smoke-profile');

async function main() {
  await fs.rm(smokeProfile, { recursive: true, force: true });
  await fs.mkdir(smokeProfile, { recursive: true });

  const env = {
    ...process.env,
    ROKBOT_HEADLESS_SMOKE: '1',
    ROKBOT_USER_DATA_DIR: smokeProfile,
  };
  delete env.ELECTRON_RUN_AS_NODE;

  const child = spawn(electronBin, ['.', '--headless-smoke', '--no-sandbox'], {
    cwd: root,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', (d) => {
    stdout += d.toString();
  });
  child.stderr?.on('data', (d) => {
    stderr += d.toString();
  });

  const timeout = setTimeout(() => {
    child.kill('SIGKILL');
    console.error('Smoke test timed out');
    process.exit(1);
  }, 15_000);

  const code = await new Promise((resolve) => {
    child.on('close', resolve);
  });
  clearTimeout(timeout);

  await fs.rm(smokeProfile, { recursive: true, force: true }).catch(() => {});

  if (code !== 0) {
    console.error('Electron smoke exited with code', code);
    if (stdout) console.error('STDOUT:', stdout);
    if (stderr) console.error('STDERR:', stderr);
    process.exit(code ?? 1);
  }
  console.log('Electron headless smoke passed (exit 0)');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
