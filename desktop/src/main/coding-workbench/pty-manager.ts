import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { buildCliProbeEnv } from '../codex-bridge.js';

const MAX_SESSIONS = 16;
const RING_BUFFER_BYTES = 64 * 1024;

// Zero-dependency POSIX PTY supervisor using Python 3 stdlib (pty + fcntl + termios + select).
// Protocol on supervisor stdin (line-delimited):
//   i:<base64>\n       -> write decoded bytes to PTY master
//   r:<cols>:<rows>\n  -> resize PTY via TIOCSWINSZ
//   k\n                -> terminate child process
// Supervisor stdout emits raw PTY output bytes.
const PYTHON_PTY_SCRIPT = `
import base64, errno, fcntl, os, pty, select, signal, struct, sys, termios

shell = sys.argv[1]
cwd = sys.argv[2]
cols = int(sys.argv[3]) if len(sys.argv) > 3 else 80
rows = int(sys.argv[4]) if len(sys.argv) > 4 else 24

os.chdir(cwd)
pid, master_fd = pty.fork()
if pid == 0:
    os.execvp(shell, [shell, "-l"])
    os._exit(127)

def set_size(c, r):
    try:
        c = max(10, min(c, 500))
        r = max(4, min(r, 200))
        fcntl.ioctl(master_fd, termios.TIOCSWINSZ, struct.pack("HHHH", r, c, 0, 0))
    except OSError:
        pass

set_size(cols, rows)
ctrl_fd = sys.stdin.fileno()
out_fd = sys.stdout.fileno()
ctrl_buf = b""

try:
    while True:
        rlist, _, _ = select.select([master_fd, ctrl_fd], [], [], 0.25)
        if master_fd in rlist:
            try:
                data = os.read(master_fd, 4096)
            except OSError as e:
                if e.errno in (errno.EIO, errno.EBADF):
                    break
                continue
            if not data:
                break
            view = memoryview(data)
            written = 0
            while written < len(view):
                try:
                    n = os.write(out_fd, view[written:])
                    written += n
                except OSError:
                    break
        if ctrl_fd in rlist:
            try:
                chunk = os.read(ctrl_fd, 4096)
            except OSError:
                break
            if not chunk:
                break
            ctrl_buf += chunk
            while b"\\n" in ctrl_buf:
                line, ctrl_buf = ctrl_buf.split(b"\\n", 1)
                if line.startswith(b"i:"):
                    try:
                        os.write(master_fd, base64.b64decode(line[2:]))
                    except Exception:
                        pass
                elif line.startswith(b"r:"):
                    try:
                        parts = line[2:].decode("ascii").split(":")
                        set_size(int(parts[0]), int(parts[1]))
                    except Exception:
                        pass
                elif line == b"k":
                    try:
                        os.kill(pid, signal.SIGTERM)
                    except OSError:
                        pass
                    break
        wpid, _ = os.waitpid(pid, os.WNOHANG)
        if wpid == pid:
            # drain remaining output
            while True:
                rr, _, _ = select.select([master_fd], [], [], 0.05)
                if not rr:
                    break
                try:
                    data = os.read(master_fd, 4096)
                    if not data:
                        break
                    os.write(out_fd, data)
                except OSError:
                    break
            break
finally:
    try:
        os.kill(pid, signal.SIGTERM)
    except OSError:
        pass
    try:
        os.close(master_fd)
    except OSError:
        pass
`;

export interface PtyClientListener {
  onData: (chunk: Buffer) => void;
  onExit: (code: number | null) => void;
}

interface PtySession {
  threadId: string;
  cwd: string;
  mode: 'pty' | 'pipe';
  proc: ChildProcessWithoutNullStreams;
  ring: Buffer;
  listeners: Set<PtyClientListener>;
  exited: boolean;
  lastActiveAt: number;
}

export class WorkbenchPtyManager {
  private readonly sessions = new Map<string, PtySession>();

  private appendRing(session: PtySession, chunk: Buffer): void {
    const next = session.ring.length > 0 ? Buffer.concat([session.ring, chunk]) : Buffer.from(chunk);
    session.ring = next.length > RING_BUFFER_BYTES ? next.subarray(next.length - RING_BUFFER_BYTES) : next;
  }

  private evictIfFull(): void {
    if (this.sessions.size < MAX_SESSIONS) return;
    let oldestKey: string | null = null;
    let oldestTs = Infinity;
    for (const [k, s] of this.sessions) {
      if (s.listeners.size === 0 && s.lastActiveAt < oldestTs) {
        oldestTs = s.lastActiveAt;
        oldestKey = k;
      }
    }
    if (!oldestKey) {
      for (const [k, s] of this.sessions) {
        if (s.lastActiveAt < oldestTs) {
          oldestTs = s.lastActiveAt;
          oldestKey = k;
        }
      }
    }
    if (oldestKey) this.closeThread(oldestKey);
  }

  private spawnSession(threadId: string, cwd: string, cols: number, rows: number): PtySession {
    this.evictIfFull();
    const env: NodeJS.ProcessEnv = {
      ...buildCliProbeEnv('/opt/homebrew/bin/node', process.env),
      TERM: 'xterm-256color',
      COLORTERM: 'truecolor',
    };
    const safeCols = Math.max(10, Math.min(cols || 80, 500));
    const safeRows = Math.max(4, Math.min(rows || 24, 200));

    let proc: ChildProcessWithoutNullStreams;
    let mode: 'pty' | 'pipe' = 'pty';

    if (process.platform === 'win32') {
      mode = 'pipe';
      proc = spawn('cmd.exe', ['/Q'], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    } else {
      const userShell = process.env.SHELL?.trim() || (process.platform === 'darwin' ? '/bin/zsh' : '/bin/bash');
      try {
        proc = spawn('python3', ['-u', '-c', PYTHON_PTY_SCRIPT, userShell, cwd, String(safeCols), String(safeRows)], {
          cwd,
          env,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      } catch {
        mode = 'pipe';
        proc = spawn(userShell, ['-i'], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
      }
    }

    const session: PtySession = {
      threadId,
      cwd,
      mode,
      proc,
      ring: Buffer.alloc(0),
      listeners: new Set(),
      exited: false,
      lastActiveAt: Date.now(),
    };

    const emitData = (chunk: Buffer) => {
      session.lastActiveAt = Date.now();
      this.appendRing(session, chunk);
      for (const l of session.listeners) {
        try {
          l.onData(chunk);
        } catch {
          // ignore closed client
        }
      }
    };

    proc.stdout.on('data', emitData);
    proc.stderr.on('data', (chunk: Buffer) => {
      // Only forward stderr when in pipe mode or if Python emits a fatal error before shell starts
      if (session.mode === 'pipe' || chunk.toString('utf8').includes('Traceback')) {
        emitData(chunk);
      }
    });

    const handleExit = (code: number | null) => {
      if (session.exited) return;
      session.exited = true;
      if (this.sessions.get(threadId) === session) {
        this.sessions.delete(threadId);
      }
      for (const l of session.listeners) {
        try {
          l.onExit(code);
        } catch {
          // ignore
        }
      }
      session.listeners.clear();
    };

    proc.on('error', () => {
      // Fallback to direct piped shell if python3 binary does not exist
      if (session.mode === 'pty' && session.ring.length === 0 && !session.exited) {
        const userShell = process.env.SHELL?.trim() || '/bin/sh';
        session.mode = 'pipe';
        const fallback = spawn(userShell, ['-i'], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
        session.proc = fallback;
        fallback.stdout.on('data', emitData);
        fallback.stderr.on('data', emitData);
        fallback.on('exit', handleExit);
        fallback.on('error', () => handleExit(1));
        return;
      }
      handleExit(1);
    });
    proc.on('exit', handleExit);

    this.sessions.set(threadId, session);
    return session;
  }

  attach(
    threadId: string,
    cwd: string,
    cols: number,
    rows: number,
    listener: PtyClientListener,
  ): {
    write: (data: string) => void;
    resize: (cols: number, rows: number) => void;
    detach: () => void;
    kill: () => void;
    mode: 'pty' | 'pipe';
  } {
    let session = this.sessions.get(threadId);
    if (!session || session.exited || session.cwd !== cwd) {
      if (session) this.closeThread(threadId);
      session = this.spawnSession(threadId, cwd, cols, rows);
    } else if (session.mode === 'pty' && !session.proc.stdin.destroyed) {
      session.proc.stdin.write(`r:${Math.max(10, Math.min(cols || 80, 500))}:${Math.max(4, Math.min(rows || 24, 200))}\n`);
    }

    session.listeners.add(listener);
    session.lastActiveAt = Date.now();
    if (session.ring.length > 0) {
      listener.onData(Buffer.from(session.ring));
    }

    const active = session;
    return {
      mode: active.mode,
      write(data: string) {
        if (active.exited || active.proc.stdin.destroyed) return;
        active.lastActiveAt = Date.now();
        if (active.mode === 'pty') {
          const b64 = Buffer.from(data, 'utf8').toString('base64');
          active.proc.stdin.write(`i:${b64}\n`);
        } else {
          active.proc.stdin.write(data);
        }
      },
      resize(c: number, r: number) {
        if (active.exited || active.proc.stdin.destroyed || active.mode !== 'pty') return;
        const sc = Math.max(10, Math.min(c || 80, 500));
        const sr = Math.max(4, Math.min(r || 24, 200));
        active.proc.stdin.write(`r:${sc}:${sr}\n`);
      },
      detach() {
        active.listeners.delete(listener);
      },
      kill() {
        if (!active.exited) {
          if (active.mode === 'pty' && !active.proc.stdin.destroyed) {
            try {
              active.proc.stdin.write('k\n');
            } catch {
              // ignore
            }
          }
          try {
            active.proc.kill('SIGTERM');
          } catch {
            // ignore
          }
        }
      },
    };
  }

  closeThread(threadId: string): void {
    const s = this.sessions.get(threadId);
    if (!s) return;
    this.sessions.delete(threadId);
    s.exited = true;
    s.listeners.clear();
    if (s.mode === 'pty' && !s.proc.stdin.destroyed) {
      try {
        s.proc.stdin.write('k\n');
      } catch {
        // ignore
      }
    }
    try {
      s.proc.kill('SIGTERM');
    } catch {
      // ignore
    }
  }

  dispose(): void {
    for (const id of [...this.sessions.keys()]) {
      this.closeThread(id);
    }
  }
}
