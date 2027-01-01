import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { redactSecrets } from '../lib/util.mjs';

export const TAILCAT_PROBE_RELAY_HINT =
  '若在 TUN / Fake-IP 代理环境中遇到超时或 Connection reset，可尝试切换备用 DERP 中继：' +
  'rokbot tailcat config --relay tc304a.ipn.dev && rokbot tailcat restart && rokbot tailcat probe';

function withRelayHint(message) {
  const clean = String(message || 'Tailcat 探测失败');
  return clean.includes('rokbot tailcat config --relay') ? clean : `${clean}\n提示：${TAILCAT_PROBE_RELAY_HINT}`;
}

/**
 * End-to-end forward probe: spawns a temporary `rokbot-tailcat` client in forward mode
 * against a `tailcat://` link and hits `/health` through the encrypted virtual tunnel.
 */
export async function probeTailcatLink({ binaryPath, link, timeoutMs = 25_000 } = {}) {
  if (!binaryPath) throw new Error('未找到 rokbot-tailcat 二进制文件');
  if (!link) throw new Error('缺少 tailcat:// 链接');

  const startMs = Date.now();
  const child = spawn(binaryPath, [], {
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true,
  });

  try {
    const ready = await new Promise((resolve, reject) => {
      let settled = false;
      let timer;
      let rl;
      const done = (fn, arg) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          rl?.close();
        } catch {
          // ignore
        }
        fn(arg);
      };
      timer = setTimeout(() => done(reject, new Error(withRelayHint('Tailcat forward 探测超时'))), timeoutMs);
      rl = readline.createInterface({ input: child.stdout });
      rl.on('line', (line) => {
        try {
          const val = JSON.parse(line);
          if (val.error) {
            done(reject, new Error(withRelayHint(redactSecrets(String(val.error)))));
            return;
          }
          if (val.ready && val.status?.localURL) {
            done(resolve, { localURL: val.status.localURL, path: String(val.status.path || 'unknown') });
          }
        } catch {
          // ignore non-JSON output
        }
      });
      child.stdin.on('error', (err) => done(reject, err));
      child.once('error', (err) => done(reject, err));
      child.once('exit', (code) => done(reject, new Error(withRelayHint(`Tailcat helper 提前退出 (code=${code})`))));
      child.stdin.write(`${JSON.stringify({ mode: 'forward', link })}\n`);
    });

    let resp;
    try {
      resp = await fetch(`${ready.localURL}/health`, { signal: AbortSignal.timeout(10_000) });
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? `${err.name}: ${err.message}` : String(err));
      const causeCode = err && typeof err === 'object' && err.cause && typeof err.cause === 'object' ? err.cause.code : '';
      const isNetworkOrTimeout =
        /ECONNRESET|Connection reset|fetch failed|TimeoutError|AbortError|ETIMEDOUT|ECONNREFUSED|socket hang up/i.test(
          `${msg} ${causeCode ?? ''}`,
        );
      throw new Error(isNetworkOrTimeout ? withRelayHint(`远端 /health 探测失败 (${msg})`) : `远端 /health 探测失败 (${msg})`);
    }
    if (!resp.ok) {
      throw new Error(`远端 /health 返回 HTTP ${resp.status}`);
    }
    const body = await resp.json().catch(() => ({}));
    return {
      ok: true,
      path: ready.path,
      latencyMs: Date.now() - startMs,
      hostVersion: body?.version || body?.fullVersion || null,
      bootId: body?.bootId || null,
    };
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      const killTimer = setTimeout(() => {
        try {
          if (child.exitCode === null && child.signalCode === null) {
            child.kill('SIGKILL');
          }
        } catch {
          // ignore
        }
      }, 1_000);
      killTimer.unref?.();
      const clearKillTimer = () => clearTimeout(killTimer);
      child.once('exit', clearKillTimer);
      child.once('close', clearKillTimer);
    }
  }
}
