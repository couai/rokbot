import { spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';

type WorkerChild = ChildProcessByStdio<Writable, Readable, null>;

const DEFAULT_KILL_GRACE_MS = 1_500;

function terminateWorkerChild(child: WorkerChild, graceMs = DEFAULT_KILL_GRACE_MS): void {
  try {
    if (child.stdin && !child.stdin.destroyed) child.stdin.end();
  } catch {
    // ignore
  }
  let exited = child.exitCode != null || child.signalCode != null;
  if (exited) return;
  let killTimer: ReturnType<typeof setTimeout> | null = null;
  const onExit = () => {
    exited = true;
    if (killTimer) {
      clearTimeout(killTimer);
      killTimer = null;
    }
  };
  child.once('exit', onExit);
  try {
    child.kill('SIGTERM');
  } catch {
    // ignore
  }
  if (!exited && child.exitCode == null && child.signalCode == null) {
    killTimer = setTimeout(() => {
      killTimer = null;
      child.removeListener?.('exit', onExit);
      if (!exited && child.exitCode == null && child.signalCode == null) {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
    }, graceMs);
    killTimer.unref?.();
  } else {
    child.removeListener?.('exit', onExit);
  }
}

interface PendingCall {
  resolve: (value: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const WINDOWS_WORKER_BOOTSTRAP = `
$ErrorActionPreference = 'Stop'
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = $utf8NoBom
[Console]::InputEncoding = $utf8NoBom
$OutputEncoding = $utf8NoBom
Add-Type -AssemblyName System.Windows.Forms, System.Drawing, UIAutomationClient, UIAutomationTypes
$rbCode = @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class RokBotWinWorker {
  [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public INPUTUNION U; }
  [StructLayout(LayoutKind.Explicit)] public struct INPUTUNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
  [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  [DllImport("user32.dll", SetLastError = true)] public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);
  [DllImport("user32.dll", SetLastError = true)] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int nIndex);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

  const uint INPUT_MOUSE = 0; const uint INPUT_KEYBOARD = 1;
  const uint MOUSEEVENTF_MOVE = 0x0001; const uint MOUSEEVENTF_LEFTDOWN = 0x0002; const uint MOUSEEVENTF_LEFTUP = 0x0004;
  const uint MOUSEEVENTF_RIGHTDOWN = 0x0008; const uint MOUSEEVENTF_RIGHTUP = 0x0010;
  const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020; const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
  const uint MOUSEEVENTF_WHEEL = 0x0800; const uint MOUSEEVENTF_HWHEEL = 0x1000;
  const uint MOUSEEVENTF_VIRTUALDESK = 0x4000; const uint MOUSEEVENTF_ABSOLUTE = 0x8000;
  const uint KEYEVENTF_KEYUP = 0x0002; const uint KEYEVENTF_UNICODE = 0x0004;

  static void Norm(int x, int y, out int nx, out int ny) {
    int vx = GetSystemMetrics(76); int vy = GetSystemMetrics(77);
    int vw = Math.Max(1, GetSystemMetrics(78)); int vh = Math.Max(1, GetSystemMetrics(79));
    nx = (int)Math.Round((double)(x - vx) * 65535.0 / Math.Max(1, vw - 1));
    ny = (int)Math.Round((double)(y - vy) * 65535.0 / Math.Max(1, vh - 1));
  }
  public static void Move(int x, int y) {
    SetCursorPos(x, y); int nx, ny; Norm(x, y, out nx, out ny);
    var inp = new INPUT[] { new INPUT { type = INPUT_MOUSE, U = new INPUTUNION { mi = new MOUSEINPUT { dx = nx, dy = ny, dwFlags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK } } } };
    SendInput(1, inp, Marshal.SizeOf(typeof(INPUT)));
  }
  public static void Click(int x, int y, string btn, int count) {
    Move(x, y);
    uint d = btn == "right" ? MOUSEEVENTF_RIGHTDOWN : (btn == "middle" ? MOUSEEVENTF_MIDDLEDOWN : MOUSEEVENTF_LEFTDOWN);
    uint u = btn == "right" ? MOUSEEVENTF_RIGHTUP : (btn == "middle" ? MOUSEEVENTF_MIDDLEUP : MOUSEEVENTF_LEFTUP);
    for (int i = 0; i < count; i++) {
      SendInput(2, new INPUT[] { new INPUT { type = INPUT_MOUSE, U = new INPUTUNION { mi = new MOUSEINPUT { dwFlags = d } } }, new INPUT { type = INPUT_MOUSE, U = new INPUTUNION { mi = new MOUSEINPUT { dwFlags = u } } } }, Marshal.SizeOf(typeof(INPUT)));
    }
  }
  public static void Drag(int fx, int fy, int tx, int ty, string btn, int durationMs) {
    Move(fx, fy);
    uint d = btn == "right" ? MOUSEEVENTF_RIGHTDOWN : MOUSEEVENTF_LEFTDOWN;
    uint u = btn == "right" ? MOUSEEVENTF_RIGHTUP : MOUSEEVENTF_LEFTUP;
    SendInput(1, new INPUT[] { new INPUT { type = INPUT_MOUSE, U = new INPUTUNION { mi = new MOUSEINPUT { dwFlags = d } } } }, Marshal.SizeOf(typeof(INPUT)));
    int steps = Math.Max(5, Math.Min(40, durationMs > 0 ? durationMs / 16 : 10));
    int sleepMs = durationMs > 0 ? durationMs / steps : 0;
    for (int i = 1; i <= steps; i++) {
      double t = (double)i / steps;
      Move((int)Math.Round(fx + (tx - fx) * t), (int)Math.Round(fy + (ty - fy) * t));
      if (sleepMs > 0) System.Threading.Thread.Sleep(sleepMs);
    }
    SendInput(1, new INPUT[] { new INPUT { type = INPUT_MOUSE, U = new INPUTUNION { mi = new MOUSEINPUT { dwFlags = u } } } }, Marshal.SizeOf(typeof(INPUT)));
  }
  public static void Scroll(int x, int y, int dx, int dy) {
    Move(x, y);
    if (dy != 0) SendInput(1, new INPUT[] { new INPUT { type = INPUT_MOUSE, U = new INPUTUNION { mi = new MOUSEINPUT { dwFlags = MOUSEEVENTF_WHEEL, mouseData = unchecked((uint)dy) } } } }, Marshal.SizeOf(typeof(INPUT)));
    if (dx != 0) SendInput(1, new INPUT[] { new INPUT { type = INPUT_MOUSE, U = new INPUTUNION { mi = new MOUSEINPUT { dwFlags = MOUSEEVENTF_HWHEEL, mouseData = unchecked((uint)dx) } } } }, Marshal.SizeOf(typeof(INPUT)));
  }
  public static void TypeUnicode(string text, int delayMs) {
    foreach (char c in text) {
      if (c == '\\r') continue;
      if (c == '\\n') { Hotkey(new ushort[] { 0x0D }); }
      else if (c == '\\t') { Hotkey(new ushort[] { 0x09 }); }
      else {
        SendInput(2, new INPUT[] { new INPUT { type = INPUT_KEYBOARD, U = new INPUTUNION { ki = new KEYBDINPUT { wScan = (ushort)c, dwFlags = KEYEVENTF_UNICODE } } }, new INPUT { type = INPUT_KEYBOARD, U = new INPUTUNION { ki = new KEYBDINPUT { wScan = (ushort)c, dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP } } } }, Marshal.SizeOf(typeof(INPUT)));
      }
      if (delayMs > 0) System.Threading.Thread.Sleep(delayMs);
    }
  }
  public static void Hotkey(ushort[] vks) {
    var list = new List<INPUT>();
    for (int i = 0; i < vks.Length; i++) list.Add(new INPUT { type = INPUT_KEYBOARD, U = new INPUTUNION { ki = new KEYBDINPUT { wVk = vks[i] } } });
    for (int i = vks.Length - 1; i >= 0; i--) list.Add(new INPUT { type = INPUT_KEYBOARD, U = new INPUTUNION { ki = new KEYBDINPUT { wVk = vks[i], dwFlags = KEYEVENTF_KEYUP } } });
    SendInput((uint)list.Count, list.ToArray(), Marshal.SizeOf(typeof(INPUT)));
  }
}
'@
if (-not ('RokBotWinWorker' -as [type])) { Add-Type -TypeDefinition $rbCode -Language CSharp }
try { [RokBotWinWorker]::SetProcessDPIAware() | Out-Null } catch {}
[Console]::Out.WriteLine('{"ready":true}')
[Console]::Out.Flush()
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  if ([string]::IsNullOrWhiteSpace($line)) { continue }
  $reqId = $null
  try {
    $req = ConvertFrom-Json $line
    $reqId = $req.id
    $cmd = [string]$req.cmd
    $resp = @{ ok = $true; id = $reqId }
    switch ($cmd) {
      'mouseMove' { [RokBotWinWorker]::Move([int]$req.x, [int]$req.y) }
      'mouseClick' { [RokBotWinWorker]::Click([int]$req.x, [int]$req.y, [string]$req.button, [int]$req.count) }
      'mouseDrag' { [RokBotWinWorker]::Drag([int]$req.fromX, [int]$req.fromY, [int]$req.toX, [int]$req.toY, [string]$req.button, [int]$req.durationMs) }
      'mouseScroll' { [RokBotWinWorker]::Scroll([int]$req.x, [int]$req.y, [int]$req.deltaX, [int]$req.deltaY) }
      'typeText' {
        $txt = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String([string]$req.textB64))
        [RokBotWinWorker]::TypeUnicode($txt, [int]$req.delayMs)
      }
      'hotkey' {
        $vks = [uint16[]]@($req.vks | ForEach-Object { [uint16]$_ })
        [RokBotWinWorker]::Hotkey($vks)
      }
      'displays' {
        $i = 0
        $list = @([System.Windows.Forms.Screen]::AllScreens | ForEach-Object {
          $i++
          @{ id = "display-$i"; name = $_.DeviceName; x = $_.Bounds.X; y = $_.Bounds.Y; width = $_.Bounds.Width; height = $_.Bounds.Height; scaleFactor = 1; isPrimary = [bool]$_.Primary }
        })
        $resp.displays = $list
      }
      'activeWindow' {
        $h = [RokBotWinWorker]::GetForegroundWindow()
        if ($h -eq [IntPtr]::Zero) { $resp.window = $null }
        else {
          $sb = New-Object System.Text.StringBuilder 512
          [RokBotWinWorker]::GetWindowText($h, $sb, 512) | Out-Null
          $pidOut = [uint32]0; [RokBotWinWorker]::GetWindowThreadProcessId($h, [ref]$pidOut) | Out-Null
          $proc = Get-Process -Id $pidOut -ErrorAction SilentlyContinue
          $r = New-Object RokBotWinWorker+RECT; [RokBotWinWorker]::GetWindowRect($h, [ref]$r) | Out-Null
          $resp.window = @{ id = [string]$h.ToInt64(); appName = [string]$proc.ProcessName; title = $sb.ToString(); pid = [int]$pidOut; x = $r.Left; y = $r.Top; width = [Math]::Max(0, $r.Right - $r.Left); height = [Math]::Max(0, $r.Bottom - $r.Top); focused = $true; isFocused = $true; isMinimized = $false; bounds = @{ x = $r.Left; y = $r.Top; width = [Math]::Max(0, $r.Right - $r.Left); height = [Math]::Max(0, $r.Bottom - $r.Top) } }
        }
      }
      'listWindows' {
        $fg = [RokBotWinWorker]::GetForegroundWindow()
        $list = @(Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle -ne '' } | ForEach-Object {
          $r = New-Object RokBotWinWorker+RECT; [RokBotWinWorker]::GetWindowRect($_.MainWindowHandle, [ref]$r) | Out-Null
          $f = ($_.MainWindowHandle -eq $fg)
          @{ id = [string]$_.MainWindowHandle.ToInt64(); appName = $_.ProcessName; title = $_.MainWindowTitle; pid = $_.Id; x = $r.Left; y = $r.Top; width = [Math]::Max(0, $r.Right - $r.Left); height = [Math]::Max(0, $r.Bottom - $r.Top); focused = $f; isFocused = $f; isMinimized = $false; bounds = @{ x = $r.Left; y = $r.Top; width = [Math]::Max(0, $r.Right - $r.Left); height = [Math]::Max(0, $r.Bottom - $r.Top) } }
        })
        $resp.windows = $list
      }
      'focusWindow' {
        $needle = [string]$req.needle
        $hwnd = [IntPtr]::new([long]($req.hwnd))
        if ($hwnd -ne [IntPtr]::Zero) {
          [RokBotWinWorker]::ShowWindow($hwnd, 9) | Out-Null; [RokBotWinWorker]::SetForegroundWindow($hwnd) | Out-Null; $resp.focused = $true
        } else {
          $p = Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and ($_.ProcessName -like "*$needle*" -or $_.MainWindowTitle -like "*$needle*") } | Select-Object -First 1
          if ($p) { [RokBotWinWorker]::ShowWindow($p.MainWindowHandle, 9) | Out-Null; [RokBotWinWorker]::SetForegroundWindow($p.MainWindowHandle) | Out-Null; $resp.focused = $true } else { $resp.focused = $false }
        }
      }
      'screenshot' {
        $dx = [int]$req.x; $dy = [int]$req.y; $dw = [int]$req.width; $dh = [int]$req.height
        $tw = [int]$req.targetWidth; $th = [int]$req.targetHeight
        $fmt = [string]$req.format; $q = [long]$req.quality
        $bmp = New-Object System.Drawing.Bitmap($dw, $dh)
        $g = [System.Drawing.Graphics]::FromImage($bmp); $g.CopyFromScreen($dx, $dy, 0, 0, $bmp.Size); $g.Dispose()
        $out = $bmp
        if ($tw -gt 0 -and $th -gt 0 -and ($tw -ne $dw -or $th -ne $dh)) {
          $out = New-Object System.Drawing.Bitmap($tw, $th)
          $sg = [System.Drawing.Graphics]::FromImage($out); $sg.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic; $sg.DrawImage($bmp, 0, 0, $tw, $th); $sg.Dispose()
        }
        $ms = New-Object System.IO.MemoryStream
        if ($fmt -eq 'jpeg') {
          $codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1
          $ep = New-Object System.Drawing.Imaging.EncoderParameters(1)
          $ep.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, $q)
          $out.Save($ms, $codec, $ep)
          $resp.mimeType = 'image/jpeg'
        } else {
          $out.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
          $resp.mimeType = 'image/png'
        }
        $resp.width = $out.Width; $resp.height = $out.Height
        $resp.base64 = [System.Convert]::ToBase64String($ms.ToArray())
        $ms.Dispose(); if ($out -ne $bmp) { $out.Dispose() }; $bmp.Dispose()
      }
      'uiTree' {
        $maxDepth = [int]$req.maxDepth; $maxNodes = [int]$req.maxNodes
        $h = [RokBotWinWorker]::GetForegroundWindow()
        if ($h -eq [IntPtr]::Zero) { $resp.appName = ''; $resp.windowTitle = ''; $resp.nodes = @() }
        else {
          $root = [System.Windows.Automation.AutomationElement]::FromHandle($h)
          $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
          $nodes = New-Object System.Collections.ArrayList
          $queue = New-Object System.Collections.Queue
          $queue.Enqueue(@{ el = $root; depth = 0 })
          $nid = 1
          while ($queue.Count -gt 0 -and $nodes.Count -lt $maxNodes) {
            $item = $queue.Dequeue(); $el = $item.el; $d = $item.depth
            try {
              $ct = $el.Current.ControlType.ProgrammaticName
              $nm = $el.Current.Name
              $br = $el.Current.BoundingRectangle
              if ($d -gt 0 -and ($nm -or ($ct -notmatch 'Group|Pane|Custom'))) {
                [void]$nodes.Add(@{ id = $nid; role = $ct; title = $nm; x = [int]$br.X; y = [int]$br.Y; width = [int]$br.Width; height = [int]$br.Height; cx = [int]($br.X + $br.Width / 2); cy = [int]($br.Y + $br.Height / 2) })
                $nid++
              }
              if ($d -lt $maxDepth) {
                $child = $walker.GetFirstChild($el)
                while ($null -ne $child -and $queue.Count -lt 1000) {
                  $queue.Enqueue(@{ el = $child; depth = $d + 1 })
                  $child = $walker.GetNextSibling($child)
                }
              }
            } catch {}
          }
          $resp.appName = ''; $resp.windowTitle = $root.Current.Name; $resp.nodes = @($nodes)
        }
      }
      default { $resp = @{ ok = $false; id = $reqId; error = "Unknown cmd: $cmd" } }
    }
    [Console]::Out.WriteLine((ConvertTo-Json -InputObject $resp -Compress -Depth 6))
    [Console]::Out.Flush()
  } catch {
    $errResp = @{ ok = $false; id = $reqId; error = $_.Exception.Message }
    [Console]::Out.WriteLine((ConvertTo-Json -InputObject $errResp -Compress))
    [Console]::Out.Flush()
  }
}
`;

/**
 * Persistent PowerShell worker for Windows CUA.
 * Compiles Win32 SendInput/User32 C# wrapper once per session (~2-4s -> <20ms/action).
 */
export class WindowsCuaWorkerClient {
  private static readonly MAX_STDOUT_BUFFER_BYTES = 16 * 1024 * 1024;
  private child: WorkerChild | null = null;
  private stdoutBuf = '';
  private stdoutBufBytes = 0;
  private nextId = 1;
  private readyPromise: Promise<void> | null = null;
  private readonly pending = new Map<number, PendingCall>();
  private idleTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly psBin = 'powershell',
    private readonly idleMs = 180_000,
  ) {}

  private resetIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.idleMs <= 0) return;
    this.idleTimer = setTimeout(() => {
      if (this.pending.size === 0) this.dispose();
    }, this.idleMs);
    this.idleTimer.unref?.();
  }

  private async ensureStarted(): Promise<WorkerChild> {
    if (
      this.child &&
      !this.child.killed &&
      this.child.exitCode === null &&
      this.child.stdin &&
      this.child.stdin.writable &&
      !this.child.stdin.destroyed &&
      this.readyPromise
    ) {
      await this.readyPromise;
      if (
        !this.child ||
        this.child.killed ||
        this.child.exitCode !== null ||
        !this.child.stdin ||
        !this.child.stdin.writable ||
        this.child.stdin.destroyed
      ) {
        throw new Error('Windows CUA worker is not running');
      }
      return this.child;
    }
    const child = spawn(this.psBin, ['-NoProfile', '-NonInteractive', '-Command', '-'], {
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    });
    let onStdinError: (err: Error) => void = () => {};
    child.stdin?.on('error', (err) => onStdinError(err));
    child.unref?.();
    this.stdoutBuf = '';
    this.stdoutBufBytes = 0;
    this.child = child;

    let markReady!: () => void;
    let markReadyFail!: (err: Error) => void;
    this.readyPromise = new Promise<void>((res, rej) => {
      markReady = res;
      markReadyFail = rej;
    });
    let readySettled = false;
    const bootTimer = setTimeout(() => {
      if (!readySettled) {
        readySettled = true;
        markReadyFail(new Error('Windows CUA worker bootstrap timed out'));
        this.dispose();
      }
    }, 20_000);
    bootTimer.unref?.();

    const teardown = (reason: string) => {
      clearTimeout(bootTimer);
      if (!readySettled) {
        readySettled = true;
        markReadyFail(new Error(reason));
      }
      if (this.child !== child) {
        return;
      }
      this.child = null;
      this.readyPromise = null;
      this.stdoutBuf = '';
      this.stdoutBufBytes = 0;
      if (this.idleTimer) {
        clearTimeout(this.idleTimer);
        this.idleTimer = null;
      }
      for (const [id, entry] of this.pending.entries()) {
        clearTimeout(entry.timer);
        this.pending.delete(id);
        entry.reject(new Error(reason));
      }
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (this.child !== child) return;
      this.stdoutBufBytes += Buffer.byteLength(chunk, 'utf8');
      if (this.stdoutBufBytes > WindowsCuaWorkerClient.MAX_STDOUT_BUFFER_BYTES) {
        teardown('Windows CUA worker stdout buffer exceeded 16MB limit');
        terminateWorkerChild(child);
        return;
      }
      this.stdoutBuf += chunk;
      let nl = this.stdoutBuf.indexOf('\n');
      const hadNewline = nl !== -1;
      while (nl !== -1) {
        const line = this.stdoutBuf.slice(0, nl).replace(/^\uFEFF/, '').trim();
        this.stdoutBuf = this.stdoutBuf.slice(nl + 1);
        nl = this.stdoutBuf.indexOf('\n');
        if (!line) continue;
        try {
          const parsed = JSON.parse(line) as Record<string, unknown>;
          if (parsed.ready === true && !readySettled) {
            readySettled = true;
            clearTimeout(bootTimer);
            markReady();
            continue;
          }
          const id = typeof parsed.id === 'number' ? parsed.id : Number(parsed.id);
          const entry = Number.isFinite(id) ? this.pending.get(id) : undefined;
          if (entry) {
            clearTimeout(entry.timer);
            this.pending.delete(id);
            entry.resolve(parsed);
          }
        } catch {
          // ignore non-JSON lines
        }
      }
      if (hadNewline) {
        this.stdoutBufBytes = this.stdoutBuf.length === 0 ? 0 : Buffer.byteLength(this.stdoutBuf, 'utf8');
      }
      if (this.pending.size === 0) this.resetIdleTimer();
    });

    onStdinError = (err) => {
      if (this.child !== child) return;
      teardown(`Windows CUA worker stdin error: ${err.message}`);
    };
    child.once('error', (err) => teardown(`Windows CUA worker error: ${err.message}`));
    child.once('close', (code) => teardown(`Windows CUA worker exited (${code ?? 'null'})`));

    if (!child.stdin || !child.stdin.writable || child.stdin.destroyed) {
      teardown('Windows CUA worker stdin is not writable');
    } else {
      try {
        child.stdin.write(WINDOWS_WORKER_BOOTSTRAP + '\n', 'utf8');
      } catch (err) {
        teardown(`Windows CUA worker bootstrap write failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    await this.readyPromise;
    this.resetIdleTimer();
    return child;
  }

  async call(payload: Record<string, unknown>, timeoutMs = 12_000): Promise<Record<string, unknown>> {
    const child = await this.ensureStarted();
    const id = this.nextId++;
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    const line = JSON.stringify({ ...payload, id }) + '\n';
    return await new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        if (this.pending.size === 0) this.resetIdleTimer();
        reject(new Error(`Windows CUA worker command "${String(payload.cmd)}" timed out after ${timeoutMs}ms`));
      }, Math.max(500, timeoutMs));
      timer.unref?.();

      this.pending.set(id, { resolve, reject, timer });
      if (!child || !child.stdin || !child.stdin.writable || child.stdin.destroyed) {
        clearTimeout(timer);
        this.pending.delete(id);
        if (this.pending.size === 0) this.resetIdleTimer();
        reject(new Error('Windows CUA worker stdin is not writable'));
        return;
      }
      try {
        child.stdin.write(line, 'utf8');
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        if (this.pending.size === 0) this.resetIdleTimer();
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  dispose(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    const child = this.child;
    this.child = null;
    this.readyPromise = null;
    this.stdoutBuf = '';
    this.stdoutBufBytes = 0;
    if (child) {
      terminateWorkerChild(child);
    }
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(new Error('Windows CUA worker disposed'));
    }
  }
}
