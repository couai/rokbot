import { WindowsCuaWorkerClient } from '../win-cua-worker.js';
import { encodeUtf8Base64 } from './commands.js';
import type { PlatformContext, PlatformDriver } from './platform.js';
import { assertButton, assertCoordinate, DEFAULT_HOST_OS_TIMEOUT_MS } from './safety.js';
import { fileCaptureOutput } from './screenshots.js';
import type { HostDisplayInfo, HostUiNode, HostWindowInfo } from './types.js';
import { buildWindowsPowerShellCommand, encodePowerShellCommand, resolveWindowsVkCode } from './windows-input.js';

const WIN_DPI_PREAMBLE = `Add-Type -MemberDefinition '[DllImport("user32.dll")] public static extern bool SetProcessDPIAware();' -Name RokBotDpi -Namespace RokBot -ErrorAction SilentlyContinue; try { [RokBot.RokBotDpi]::SetProcessDPIAware() | Out-Null } catch {};`;

export function createWindowsDriver(context: PlatformContext, outputEncoding: string): PlatformDriver {
  const { env, runner, isMocked, getCapabilities, readFileAsync } = context;
  const winWorker = !isMocked ? new WindowsCuaWorkerClient(undefined) : null;

  const runPs = async (script: string, timeoutMs = DEFAULT_HOST_OS_TIMEOUT_MS, psBin = 'powershell') => {
    const encoded = encodePowerShellCommand(script);
    return await runner(psBin, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
      timeoutMs,
      env,
    });
  };

  const clipboardGet = async (): Promise<{ text: string }> => {
    const caps = getCapabilities(true);
    try {
      const { stdout } = await runPs('Get-Clipboard -Raw', 3000, caps.powershellBin || 'powershell');
      return { text: stdout.replace(/\r?\n$/, '') };
    } catch {
      return { text: '' };
    }
  };

  const clipboardSet = async (text: string): Promise<{ ok: boolean }> => {
    const caps = getCapabilities(true);
    const b64 = encodeUtf8Base64(text);
    await runPs(
      `$t = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${b64}')); Set-Clipboard -Value $t`,
      3000,
      caps.powershellBin || 'powershell',
    );
    return { ok: true };
  };

  return {
    dispose: winWorker ? () => winWorker.dispose() : undefined,
    clipboardGet,
    clipboardSet,

    async getDisplays(caps, cacheAndReturn) {
      if (winWorker) {
        try {
          const wResp = await winWorker.call({ cmd: 'displays' }, 6000);
          if (wResp.ok === true && Array.isArray(wResp.displays) && wResp.displays.length > 0) {
            return cacheAndReturn(wResp.displays as HostDisplayInfo[]);
          }
        } catch {
          // fallback below
        }
      }
      try {
        const ps = [
          outputEncoding,
          WIN_DPI_PREAMBLE,
          'Add-Type -AssemblyName System.Windows.Forms;',
          '$i = 0;',
          '$list = @([System.Windows.Forms.Screen]::AllScreens | ForEach-Object {',
          '  $i++;',
          '  @{ id = "display-$i"; name = $_.DeviceName; x = $_.Bounds.X; y = $_.Bounds.Y; width = $_.Bounds.Width; height = $_.Bounds.Height; scaleFactor = 1; isPrimary = [bool]$_.Primary }',
          '});',
          'ConvertTo-Json -InputObject $list -Compress',
        ].join(' ');
        const { stdout } = await runPs(ps, 5000, caps.powershellBin || 'powershell');
        const parsed = JSON.parse(stdout.trim());
        const arr = (Array.isArray(parsed) ? parsed : [parsed]).filter(Boolean) as HostDisplayInfo[];
        if (arr.length > 0) return cacheAndReturn(arr);
      } catch {
        // fallback default
      }
      return [{ id: 'display-1', name: 'DISPLAY1', x: 0, y: 0, width: 1920, height: 1080, scaleFactor: 1, isPrimary: true }];
    },

    async capture(request) {
      const { tmpFile, caps, display, format, quality, targetW, targetH } = request;
      if (winWorker) {
        try {
          const wShot = await winWorker.call(
            {
              cmd: 'screenshot',
              x: display.x,
              y: display.y,
              width: display.width,
              height: display.height,
              targetWidth: targetW,
              targetHeight: targetH,
              format,
              quality,
            },
            12_000,
          );
          if (wShot.ok === true && typeof wShot.base64 === 'string' && wShot.base64.length > 0) {
            const bytes = Buffer.from(wShot.base64, 'base64');
            return {
              bytes,
              contentType: wShot.mimeType === 'image/jpeg' ? 'image/jpeg' : 'image/png',
              width: Number(wShot.width ?? targetW),
              height: Number(wShot.height ?? targetH),
              logicalWidth: display.width,
              logicalHeight: display.height,
              scaleFactor: display.scaleFactor,
              displayId: display.id,
            };
          }
        } catch {
          // fallback to one-shot powershell below
        }
      }
      const safePath = tmpFile.replace(/'/g, "''");
      const ps = [
        outputEncoding,
        WIN_DPI_PREAMBLE,
        'Add-Type -AssemblyName System.Windows.Forms, System.Drawing;',
        `$bmp = New-Object System.Drawing.Bitmap(${display.width}, ${display.height});`,
        '$g = [System.Drawing.Graphics]::FromImage($bmp);',
        `$g.CopyFromScreen(${display.x}, ${display.y}, 0, 0, $bmp.Size);`,
        '$g.Dispose();',
        '$out = $bmp;',
        targetW !== display.width || targetH !== display.height
          ? [
              `$out = New-Object System.Drawing.Bitmap(${targetW}, ${targetH});`,
              '$sg = [System.Drawing.Graphics]::FromImage($out);',
              '$sg.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic;',
              `$sg.DrawImage($bmp, 0, 0, ${targetW}, ${targetH});`,
              '$sg.Dispose();',
            ].join(' ')
          : '',
        format === 'jpeg'
          ? [
              '$codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq "image/jpeg" } | Select-Object -First 1;',
              '$ep = New-Object System.Drawing.Imaging.EncoderParameters(1);',
              `$ep.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, [long]${quality});`,
              `$out.Save('${safePath}', $codec, $ep);`,
            ].join(' ')
          : `$out.Save('${safePath}', [System.Drawing.Imaging.ImageFormat]::Png);`,
        'if ($out -ne $bmp) { $out.Dispose() }; $bmp.Dispose();',
      ]
        .filter(Boolean)
        .join(' ');
      await runPs(ps, 12_000, caps.powershellBin || 'powershell');
      const bytes = await readFileAsync(tmpFile);
      return fileCaptureOutput(bytes, request);
    },

    cropImage: {
      available: (caps) => Boolean(caps.hasPowerShell),
      async run({ tmpIn, tmpOut, cx, cy, cw, ch, targetW, targetH, outFormat, caps }) {
        const safeIn = tmpIn.replace(/'/g, "''");
        const safeOut = tmpOut.replace(/'/g, "''");
        const ps = [
          'Add-Type -AssemblyName System.Drawing;',
          `$src = [System.Drawing.Bitmap]::FromFile('${safeIn}');`,
          `$rect = New-Object System.Drawing.Rectangle(${cx}, ${cy}, ${cw}, ${ch});`,
          '$cropped = $src.Clone($rect, $src.PixelFormat);',
          `$dst = New-Object System.Drawing.Bitmap(${targetW}, ${targetH});`,
          '$g = [System.Drawing.Graphics]::FromImage($dst);',
          '$g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic;',
          `$g.DrawImage($cropped, 0, 0, ${targetW}, ${targetH});`,
          '$g.Dispose(); $cropped.Dispose(); $src.Dispose();',
          `$dst.Save('${safeOut}', [System.Drawing.Imaging.ImageFormat]::${outFormat === 'jpeg' ? 'Jpeg' : 'Png'});`,
          '$dst.Dispose();',
        ].join(' ');
        await runPs(ps, 8000, caps.powershellBin || 'powershell');
      },
    },

    async listWindows(caps) {
      if (winWorker) {
        try {
          const wResp = await winWorker.call({ cmd: 'listWindows' }, 5000);
          if (wResp.ok === true && Array.isArray(wResp.windows)) {
            return wResp.windows as HostWindowInfo[];
          }
        } catch {
          // fallback below
        }
      }
      try {
        const ps = [
          outputEncoding,
          WIN_DPI_PREAMBLE,
          'Add-Type -MemberDefinition \'[StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; } [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect); [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();\' -Name RokBotWin -Namespace RokBot -ErrorAction SilentlyContinue;',
          '$fg = [RokBot.RokBotWin]::GetForegroundWindow();',
          '$list = @(Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle -ne "" } | ForEach-Object {',
          '  $r = New-Object RokBot.RokBotWin+RECT;',
          '  [RokBot.RokBotWin]::GetWindowRect($_.MainWindowHandle, [ref]$r) | Out-Null;',
          '  @{ id = [string]$_.MainWindowHandle.ToInt64(); appName = $_.ProcessName; title = $_.MainWindowTitle; pid = $_.Id; x = $r.Left; y = $r.Top; width = [Math]::Max(0, $r.Right - $r.Left); height = [Math]::Max(0, $r.Bottom - $r.Top); focused = ($_.MainWindowHandle -eq $fg) }',
          '});',
          'ConvertTo-Json -InputObject $list -Compress',
        ].join(' ');
        const { stdout } = await runPs(ps, 5000, caps.powershellBin || 'powershell');
        const parsed = JSON.parse(stdout.trim() || '[]');
        return (Array.isArray(parsed) ? parsed : [parsed]).filter(Boolean) as HostWindowInfo[];
      } catch {
        return [];
      }
    },

    async getActiveWindow(caps) {
      if (winWorker) {
        try {
          const wResp = await winWorker.call({ cmd: 'activeWindow' }, 4000);
          if (wResp.ok === true && 'window' in wResp) {
            return (wResp.window ?? null) as HostWindowInfo | null;
          }
        } catch {
          // fallback below
        }
      }
      try {
        const ps = [
          outputEncoding,
          WIN_DPI_PREAMBLE,
          'Add-Type -MemberDefinition \'[StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; } [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow(); [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect); [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, System.Text.StringBuilder text, int count); [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);\' -Name RokBotFg -Namespace RokBot -ErrorAction SilentlyContinue;',
          '$h = [RokBot.RokBotFg]::GetForegroundWindow();',
          'if ($h -eq [IntPtr]::Zero) { "null" } else {',
          '  $sb = New-Object System.Text.StringBuilder 512;',
          '  [RokBot.RokBotFg]::GetWindowText($h, $sb, 512) | Out-Null;',
          '  $pidOut = [uint32]0; [RokBot.RokBotFg]::GetWindowThreadProcessId($h, [ref]$pidOut) | Out-Null;',
          '  $proc = Get-Process -Id $pidOut -ErrorAction SilentlyContinue;',
          '  $r = New-Object RokBot.RokBotFg+RECT; [RokBot.RokBotFg]::GetWindowRect($h, [ref]$r) | Out-Null;',
          '  ConvertTo-Json -Compress @{ id = [string]$h.ToInt64(); appName = [string]$proc.ProcessName; title = $sb.ToString(); pid = [int]$pidOut; x = $r.Left; y = $r.Top; width = [Math]::Max(0, $r.Right - $r.Left); height = [Math]::Max(0, $r.Bottom - $r.Top); focused = $true }',
          '}',
        ].join(' ');
        const { stdout } = await runPs(ps, 4000, caps.powershellBin || 'powershell');
        const trimmed = stdout.trim();
        if (!trimmed || trimmed === 'null') return null;
        return JSON.parse(trimmed) as HostWindowInfo;
      } catch {
        return null;
      }
    },

    async focusWindow(caps, opts, target) {
      if (winWorker) {
        try {
          const numericHandle = opts.windowId && /^\d+$/.test(opts.windowId.trim()) ? Number(opts.windowId.trim()) : 0;
          const wResp = await winWorker.call({ cmd: 'focusWindow', needle: target, hwnd: numericHandle }, 4000);
          if (wResp.ok === true && typeof wResp.focused === 'boolean') return wResp.focused;
        } catch {
          // fallback below
        }
      }
      const targetB64 = encodeUtf8Base64(target);
      const numericHandle = opts.windowId && /^\d+$/.test(opts.windowId.trim()) ? opts.windowId.trim() : '0';
      const ps = [
        'Add-Type -MemberDefinition \'[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd); [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);\' -Name RokBotFocus -Namespace RokBot -ErrorAction SilentlyContinue;',
        `$needle = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${targetB64}'));`,
        `$hwnd = [IntPtr]::new([long]${numericHandle});`,
        'if ($hwnd -ne [IntPtr]::Zero) { [RokBot.RokBotFocus]::ShowWindow($hwnd, 9) | Out-Null; [RokBot.RokBotFocus]::SetForegroundWindow($hwnd) | Out-Null; "OK" } else {',
        '  $p = Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and ($_.ProcessName -like "*$needle*" -or $_.MainWindowTitle -like "*$needle*") } | Select-Object -First 1;',
        '  if ($p) { [RokBot.RokBotFocus]::ShowWindow($p.MainWindowHandle, 9) | Out-Null; [RokBot.RokBotFocus]::SetForegroundWindow($p.MainWindowHandle) | Out-Null; "OK" } else { "MISS" }',
        '}',
      ].join(' ');
      const { stdout } = await runPs(ps, 4000, caps.powershellBin || 'powershell');
      return stdout.trim() === 'OK';
    },

    async launchApp(target, launchArgs) {
      const caps = getCapabilities(true);
      const targetB64 = encodeUtf8Base64(target);
      const argsJsonB64 = encodeUtf8Base64(JSON.stringify(launchArgs));
      const ps = [
        `$fp = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${targetB64}'));`,
        `$al = @(ConvertFrom-Json ([System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${argsJsonB64}'))));`,
        'if ($al.Count -gt 0) { Start-Process -FilePath $fp -ArgumentList $al } else { Start-Process -FilePath $fp }',
      ].join(' ');
      await runPs(ps, 6000, caps.powershellBin || 'powershell');
      return { launched: true, appName: target };
    },

    async getUiTree(caps, maxDepth, maxNodes) {
      if (winWorker) {
        try {
          const wResp = await winWorker.call({ cmd: 'uiTree', maxDepth, maxNodes }, 8000);
          if (wResp.ok === true && Array.isArray(wResp.nodes)) {
            return {
              appName: String(wResp.appName ?? ''),
              windowTitle: String(wResp.windowTitle ?? ''),
              nodes: wResp.nodes as HostUiNode[],
            };
          }
        } catch {
          // fallback below
        }
      }
      try {
        const ps = [
          outputEncoding,
          WIN_DPI_PREAMBLE,
          'Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes;',
          'Add-Type -MemberDefinition \'[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();\' -Name RokBotUiFg -Namespace RokBot -ErrorAction SilentlyContinue;',
          '$h = [RokBot.RokBotUiFg]::GetForegroundWindow();',
          'if ($h -eq [IntPtr]::Zero) { ConvertTo-Json -Compress @{ appName = ""; windowTitle = ""; nodes = @() } } else {',
          '  $root = [System.Windows.Automation.AutomationElement]::FromHandle($h);',
          '  $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker;',
          '  $nodes = New-Object System.Collections.ArrayList;',
          '  $queue = New-Object System.Collections.Queue;',
          '  $queue.Enqueue(@{ el = $root; depth = 0 });',
          `  while ($queue.Count -gt 0 -and $nodes.Count -lt ${maxNodes}) {`,
          '    $item = $queue.Dequeue();',
          '    $el = $item.el; $d = $item.depth;',
          '    try {',
          '      $ct = $el.Current.ControlType.ProgrammaticName;',
          '      $nm = $el.Current.Name;',
          '      $br = $el.Current.BoundingRectangle;',
          '      if ($d -gt 0) {',
          '        [void]$nodes.Add(@{ role = $ct; title = $nm; x = [int]$br.X; y = [int]$br.Y; width = [int]$br.Width; height = [int]$br.Height });',
          '      }',
          `      if ($d -lt ${maxDepth}) {`,
          '        $child = $walker.GetFirstChild($el);',
          '        while ($child -ne $null -and $queue.Count -lt 1000) {',
          '          $queue.Enqueue(@{ el = $child; depth = $d + 1 });',
          '          $child = $walker.GetNextSibling($child);',
          '        }',
          '      }',
          '    } catch {}',
          '  }',
          '  ConvertTo-Json -Compress -Depth 4 @{ appName = ""; windowTitle = $root.Current.Name; nodes = @($nodes) }',
          '}',
        ].join(' ');
        const { stdout } = await runPs(ps, 8000, caps.powershellBin || 'powershell');
        return JSON.parse(stdout.trim()) as { appName: string; windowTitle: string; nodes: HostUiNode[] };
      } catch {
        return { appName: '', windowTitle: '', nodes: [] };
      }
    },

    async executeInput(action, caps) {
      if (winWorker) {
        try {
          let payload: Record<string, unknown> | null = null;
          if (action.type === 'mouseMove') {
            payload = { cmd: 'mouseMove', x: assertCoordinate(action.x, 'x'), y: assertCoordinate(action.y, 'y') };
          } else if (action.type === 'mouseClick') {
            payload = {
              cmd: 'mouseClick',
              x: assertCoordinate(action.x, 'x'),
              y: assertCoordinate(action.y, 'y'),
              button: assertButton(action.button),
              count: action.clickCount >= 3 ? 3 : action.clickCount === 2 ? 2 : 1,
            };
          } else if (action.type === 'mouseDrag') {
            payload = {
              cmd: 'mouseDrag',
              fromX: assertCoordinate(action.fromX, 'x'),
              fromY: assertCoordinate(action.fromY, 'y'),
              toX: assertCoordinate(action.toX, 'x'),
              toY: assertCoordinate(action.toY, 'y'),
              button: action.button === 'right' ? 'right' : 'left',
              durationMs: Math.min(5000, Math.max(0, Math.round(action.durationMs))),
            };
          } else if (action.type === 'mouseScroll') {
            payload = {
              cmd: 'mouseScroll',
              x: assertCoordinate(action.x, 'x'),
              y: assertCoordinate(action.y, 'y'),
              deltaX: Math.max(-5000, Math.min(5000, Math.round(action.deltaX))),
              deltaY: Math.max(-5000, Math.min(5000, Math.round(action.deltaY))),
            };
          } else if (action.type === 'typeText') {
            if (!action.text) throw new Error('typeText requires non-empty text');
            payload = {
              cmd: 'typeText',
              textB64: encodeUtf8Base64(action.text),
              delayMs: Math.min(200, Math.max(0, Math.round(action.delayMs))),
            };
          } else if (action.type === 'hotkey') {
            payload = { cmd: 'hotkey', vks: action.keys.map((k) => resolveWindowsVkCode(k)) };
          }
          if (payload) {
            const wResp = await winWorker.call(payload, DEFAULT_HOST_OS_TIMEOUT_MS);
            if (wResp.ok === true) return { method: 'win32-worker' };
          }
        } catch {
          // fallback to one-shot powershell below
        }
      }
      const spec = buildWindowsPowerShellCommand(action, caps.powershellBin || 'powershell');
      await runner(spec.file, spec.args, { timeoutMs: spec.timeoutMs, env });
      return { method: 'win32-sendinput' };
    },

    async openUrl(safeUrl, caps) {
      const b64 = encodeUtf8Base64(safeUrl);
      await runPs(
        `$u = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${b64}')); Start-Process $u`,
        5000,
        caps.powershellBin || 'powershell',
      );
      return { ok: true, url: safeUrl };
    },
  };
}
