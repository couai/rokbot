#!/usr/bin/env node
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function printUsage() {
  console.log(`Usage:
  node scripts/sign-release.mjs --in <unsigned-apk> --out <signed-apk> [options]

Options:
  --in <path>               Path to unsigned release APK (required)
  --out <path>              Path to output signed & zipaligned APK (required)
  --key-file <path>         Path to signing JSON (default: ~/.rokbot-local/android-signing.json)
  --expected-sha256 <hex>   Optional expected SHA-256 hex digest of signing certificate DER
  -h, --help                Show this help message
`);
}

function expandHome(inputPath) {
  if (inputPath === '~') return os.homedir();
  if (inputPath.startsWith('~/') || inputPath.startsWith('~\\')) {
    return path.join(os.homedir(), inputPath.slice(2));
  }
  return inputPath;
}

function parseArgs(argv) {
  const args = {
    inPath: null,
    outPath: null,
    keyFile: path.join(os.homedir(), '.rokbot-local', 'android-signing.json'),
    expectedSha256: null,
  };

  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === '-h' || flag === '--help') {
      printUsage();
      process.exit(0);
    }
    const next = argv[i + 1];
    if (flag === '--in') {
      if (!next) throw new Error('Missing value for --in');
      args.inPath = path.resolve(expandHome(next));
      i++;
    } else if (flag === '--out') {
      if (!next) throw new Error('Missing value for --out');
      args.outPath = path.resolve(expandHome(next));
      i++;
    } else if (flag === '--key-file') {
      if (!next) throw new Error('Missing value for --key-file');
      args.keyFile = path.resolve(expandHome(next));
      i++;
    } else if (flag === '--expected-sha256') {
      if (!next) throw new Error('Missing value for --expected-sha256');
      args.expectedSha256 = next.replace(/[:\s-]/g, '').toLowerCase();
      i++;
    } else {
      throw new Error(`Unknown argument: ${flag}`);
    }
  }

  if (!args.inPath || !args.outPath) {
    throw new Error('Both --in and --out are required.');
  }
  if (args.expectedSha256 && !/^[0-9a-f]{64}$/.test(args.expectedSha256)) {
    throw new Error('Invalid --expected-sha256 (must be 64 hex characters).');
  }
  return args;
}

function parseCertificateDer(rawCert) {
  if (typeof rawCert !== 'string' || !rawCert.trim()) {
    throw new Error('Missing or empty "certificate" field in key file.');
  }
  const trimmed = rawCert.trim();
  let b64;
  if (trimmed.includes('-----BEGIN CERTIFICATE-----')) {
    const match = trimmed.match(/-----BEGIN CERTIFICATE-----([\s\S]*?)-----END CERTIFICATE-----/);
    if (!match) {
      throw new Error('Malformed PEM certificate in key file.');
    }
    b64 = match[1].replace(/\s+/g, '');
  } else {
    b64 = trimmed.replace(/\s+/g, '');
  }
  const der = Buffer.from(b64, 'base64');
  if (der.length === 0) {
    throw new Error('Decoded certificate DER is empty.');
  }
  // Validate X.509 structure without leaking anything sensitive.
  new crypto.X509Certificate(der);
  return der;
}

function parsePrivateKeyPkcs8Der(rawKey) {
  if (typeof rawKey !== 'string' || !rawKey.trim()) {
    throw new Error('Missing or empty "privateKey" field in key file.');
  }
  const trimmed = rawKey.trim();
  try {
    let keyObj;
    if (trimmed.includes('-----BEGIN ')) {
      keyObj = crypto.createPrivateKey({ key: trimmed, format: 'pem' });
    } else {
      const der = Buffer.from(trimmed.replace(/\s+/g, ''), 'base64');
      if (der.length === 0) {
        throw new Error('empty key bytes');
      }
      keyObj = crypto.createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
    }
    return keyObj.export({ type: 'pkcs8', format: 'der' });
  } catch (err) {
    // Never include raw privateKey material in error messages.
    const reason = err && typeof err === 'object' && 'code' in err && err.code
      ? String(err.code)
      : 'invalid private key format';
    throw new Error(`Failed to parse privateKey from key file (${reason}).`);
  }
}

function compareVersionsDesc(a, b) {
  const pa = a.split('.').map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.split('.').map((n) => Number.parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const diff = (pb[i] || 0) - (pa[i] || 0);
    if (diff !== 0) return diff;
  }
  return b.localeCompare(a);
}

function findBuildTools() {
  const androidHome = process.env.ANDROID_HOME
    || process.env.ANDROID_SDK_ROOT
    || path.join(os.homedir(), 'Library', 'Android', 'sdk');
  const buildToolsDir = path.join(androidHome, 'build-tools');
  if (!fs.existsSync(buildToolsDir)) {
    throw new Error(`Android build-tools directory not found at ${buildToolsDir}`);
  }

  const exeExt = process.platform === 'win32' ? '.exe' : '';
  const batExt = process.platform === 'win32' ? '.bat' : '';

  const candidates = fs.readdirSync(buildToolsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .filter((ver) => {
      const dir = path.join(buildToolsDir, ver);
      return fs.existsSync(path.join(dir, `zipalign${exeExt}`))
        && fs.existsSync(path.join(dir, `apksigner${batExt}`));
    });

  if (candidates.length === 0) {
    throw new Error(`No build-tools version containing zipalign and apksigner found in ${buildToolsDir}`);
  }

  let chosen;
  if (candidates.includes('36.0.0')) {
    chosen = '36.0.0';
  } else if (candidates.includes('35.0.0')) {
    chosen = '35.0.0';
  } else {
    candidates.sort(compareVersionsDesc);
    chosen = candidates[0];
  }

  const toolDir = path.join(buildToolsDir, chosen);
  return {
    version: chosen,
    zipalign: path.join(toolDir, `zipalign${exeExt}`),
    apksigner: path.join(toolDir, `apksigner${batExt}`),
  };
}

function runTool(bin, toolArgs, { inheritOutput = false } = {}) {
  try {
    return execFileSync(bin, toolArgs, {
      encoding: 'utf8',
      stdio: inheritOutput ? 'inherit' : ['ignore', 'pipe', 'pipe'],
      maxBuffer: 32 * 1024 * 1024,
    });
  } catch (err) {
    const stderr = err && err.stderr ? String(err.stderr).trim() : '';
    const stdout = err && err.stdout ? String(err.stdout).trim() : '';
    const detail = [stderr, stdout].filter(Boolean).join('\n');
    throw new Error(`Command failed: ${path.basename(bin)} ${toolArgs.join(' ')}${detail ? `\n${detail}` : ''}`);
  }
}

function main() {
  const args = parseArgs(process.argv.slice(2));

  if (!fs.existsSync(args.inPath)) {
    throw new Error(`Input APK not found: ${args.inPath}`);
  }
  if (!fs.existsSync(args.keyFile)) {
    throw new Error(`Signing key file not found: ${args.keyFile}`);
  }

  let keyJson;
  try {
    keyJson = JSON.parse(fs.readFileSync(args.keyFile, 'utf8'));
  } catch {
    throw new Error(`Failed to read/parse JSON signing key file: ${args.keyFile}`);
  }

  const certDer = parseCertificateDer(keyJson.certificate);
  const certSha256 = crypto.createHash('sha256').update(certDer).digest('hex').toLowerCase();
  if (args.expectedSha256 && certSha256 !== args.expectedSha256) {
    throw new Error(
      `Certificate SHA-256 mismatch: expected ${args.expectedSha256}, got ${certSha256}`
    );
  }

  const pkcs8Der = parsePrivateKeyPkcs8Der(keyJson.privateKey);
  const tools = findBuildTools();

  fs.mkdirSync(path.dirname(args.outPath), { recursive: true });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-sign-'));
  try {
    fs.chmodSync(tmpDir, 0o700);
    const keyPath = path.join(tmpDir, 'key.pk8');
    const certPath = path.join(tmpDir, 'cert.der');
    const alignedPath = path.join(tmpDir, 'aligned.apk');

    fs.writeFileSync(keyPath, pkcs8Der, { mode: 0o600 });
    fs.chmodSync(keyPath, 0o600);
    fs.writeFileSync(certPath, certDer, { mode: 0o600 });
    fs.chmodSync(certPath, 0o600);

    // Note: zipalign forbids combining -P <pagesize_kb> with -p (4KB alignment);
    // -P 16 already enforces 16KB (and thus 4KB) page alignment for uncompressed .so files.
    runTool(tools.zipalign, ['-P', '16', '-f', '-v', '4', args.inPath, alignedPath]);

    runTool(tools.apksigner, [
      'sign',
      '--key', keyPath,
      '--cert', certPath,
      '--v1-signing-enabled', 'true',
      '--v2-signing-enabled', 'true',
      '--v3-signing-enabled', 'true',
      '--out', args.outPath,
      alignedPath,
    ]);

    runTool(tools.zipalign, ['-c', '-P', '16', '4', args.outPath]);
    console.log(`Signed APK written to ${args.outPath} (build-tools ${tools.version}, cert SHA-256: ${certSha256})`);
    runTool(tools.apksigner, ['verify', '--verbose', '--print-certs', args.outPath], {
      inheritOutput: true,
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

try {
  main();
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}
