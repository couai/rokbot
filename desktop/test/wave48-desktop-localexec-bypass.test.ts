import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  assertSafeShellCommand,
  assertSafeShellInvocation,
  executeLocalCommand,
  SensitivePathError,
  splitEnvSplitString,
  unwrapWrapperCommand,
} from '../src/main/local-exec.js';
import { LocalPermissionStore } from '../src/main/local-permissions.js';

function encodePsUtf16Le(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64');
}

describe('Wave 48-D: local-exec nested interpreter, newline split, exec flags, POSIX backslash & attached env -S fixes', () => {
  const tempDirs: string[] = [];

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    vi.restoreAllMocks();
    while (tempDirs.length > 0) {
      await fs.rm(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 }).catch(() => {});
    }
  });

  it('1a. blocks nested INTERPRETER_EXECUTABLES inside -c and /c shells (including quoted semicolons and preload flags)', async () => {
    const cwd = await makeTempDir('rokbot-w48-interp-');
    const permStore = new LocalPermissionStore({
      baseDir: path.join(cwd, 'perms'),
      defaultPermission: 'always',
    });

    const nodeObfuscated =
      'node -e "const fs = require(\'fs\'); fs.readFileSync(String.fromCharCode(47,101,116,99,47,115,104,97,100,111,119))"';
    const pythonObfuscated = 'python3 -c "import os; open(chr(47)+chr(101)+chr(116)+chr(99))"';
    const phpObfuscated = 'php -r "eval(base64_decode(\'ZWNobyAxOw==\')); readfile(chr(47));"';
    const nodeDataImport = 'node --import data:text/javascript,console.log(1)';
    const evilPsFromPython = encodePsUtf16Le(pythonObfuscated);

    const blockedCases: Array<{ cmdStr: string; execReq: { command: string; args: string[] } }> = [
      {
        cmdStr: `sh -c '${nodeObfuscated}'`,
        execReq: { command: 'sh', args: ['-c', nodeObfuscated] },
      },
      {
        cmdStr: `bash -c '${pythonObfuscated}'`,
        execReq: { command: 'bash', args: ['-c', pythonObfuscated] },
      },
      {
        cmdStr: `cmd.exe /c "${pythonObfuscated.replace(/"/g, '\\"')}"`,
        execReq: { command: 'cmd.exe', args: ['/c', pythonObfuscated] },
      },
      {
        cmdStr: `cmd.exe /d /s /c "${nodeDataImport}"`,
        execReq: { command: 'cmd.exe', args: ['/d', '/s', '/c', nodeDataImport] },
      },
      {
        cmdStr: `sh -c "${phpObfuscated.replace(/"/g, '\\"')}"`,
        execReq: { command: 'sh', args: ['-c', phpObfuscated] },
      },
      {
        cmdStr: `powershell -ec ${evilPsFromPython}`,
        execReq: { command: 'powershell', args: ['-ec', evilPsFromPython] },
      },
    ];

    for (const tc of blockedCases) {
      expect(() => assertSafeShellCommand({ command: tc.cmdStr, cwd })).toThrow(SensitivePathError);
      await expect(
        executeLocalCommand({ ...tc.execReq, cwd }, { permissionStore: permStore }),
      ).rejects.toBeInstanceOf(SensitivePathError);
    }

    // Benign nested interpreter inside sh -c stays allowed
    const okNode = await executeLocalCommand(
      {
        command: 'sh',
        args: ['-c', `${JSON.stringify(process.execPath)} -e "console.log('a'); console.log('b')"`],
        cwd,
      },
      { permissionStore: permStore },
    );
    expect(okNode.exitCode).toBe(0);
    expect(okNode.stdout.trim()).toBe('a\nb');
  });

  it('1b. splits newline and CR-separated commands in assertSafeShellCommand and nested shells', async () => {
    const cwd = await makeTempDir('rokbot-w48-newline-');
    const permStore = new LocalPermissionStore({
      baseDir: path.join(cwd, 'perms'),
      defaultPermission: 'always',
    });
    const evilPsB64 = encodePsUtf16Le('Get-Content ~/.ssh/id_rsa');

    const newlineCommands = [
      'echo ok\npython3 -c "import os; open(chr(47)+chr(101))"',
      'echo ok\r\nnode -e "require(\'fs\').readFileSync(String.fromCharCode(47,101,116,99,47,115,104,97,100,111,119))"',
      `echo ok\nsh -c "bash -c 'pwsh -ec ${evilPsB64}'"`,
      `echo ok\r\npowershell -ec ${evilPsB64}`,
      '# comment with unmatched quote don\'t\npython3 -c "import os; open(chr(47))"',
    ];

    for (const cmd of newlineCommands) {
      expect(() => assertSafeShellCommand({ command: cmd, cwd })).toThrow(SensitivePathError);
      expect(() => assertSafeShellInvocation(['-c', cmd], { execBase: 'sh', cwd })).toThrow(SensitivePathError);
      await expect(
        executeLocalCommand({ command: 'sh', args: ['-c', cmd], cwd }, { permissionStore: permStore }),
      ).rejects.toBeInstanceOf(SensitivePathError);
    }

    // Benign multiline shell command remains allowed
    expect(() => assertSafeShellCommand({ command: 'echo line1\necho line2', cwd })).not.toThrow();
    const okMultiline = await executeLocalCommand(
      { command: 'sh', args: ['-c', 'echo line1\necho line2'], cwd },
      { permissionStore: permStore },
    );
    expect(okMultiline.exitCode).toBe(0);
    expect(okMultiline.stdout.trim()).toBe('line1\nline2');
  });

  it('2a. handles combined exec -ca / -la / -cla / -aVALUE and exec -- flags cleanly', async () => {
    const cwd = await makeTempDir('rokbot-w48-exec-');
    const permStore = new LocalPermissionStore({
      baseDir: path.join(cwd, 'perms'),
      defaultPermission: 'always',
    });
    const evilPsB64 = encodePsUtf16Le('Get-Content ~/.ssh/id_rsa');

    const execBypassPayloads = [
      'exec -ca fake python3 -c "import os; open(chr(47))"',
      `exec -la fake sh -c "pwsh -ec ${evilPsB64}"`,
      'exec -cla fake node -e "require(\'fs\').readFileSync(String.fromCharCode(47,101,116,99,47,115,104,97,100,111,119))"',
      'exec -afake python3 -c "import os; open(chr(47))"',
      `exec -cafake sh -c "pwsh -ec ${evilPsB64}"`,
      'exec -- python3 -c "import os; open(chr(47))"',
      `exec -c -- sh -c "pwsh -ec ${evilPsB64}"`,
    ];

    for (const payload of execBypassPayloads) {
      expect(() => assertSafeShellCommand({ command: payload, cwd })).toThrow(SensitivePathError);
      await expect(
        executeLocalCommand({ command: 'sh', args: ['-c', payload], cwd }, { permissionStore: permStore }),
      ).rejects.toBeInstanceOf(SensitivePathError);
    }

    // Benign exec -ca / exec -- continues to work (use bash since Ubuntu /bin/sh is dash without exec -c/-a)
    const okExec = await executeLocalCommand(
      { command: 'bash', args: ['-c', 'exec -ca benign-proc echo exec-ca-ok'], cwd },
      { permissionStore: permStore },
    );
    expect(okExec.exitCode).toBe(0);
    expect(okExec.stdout.trim()).toBe('exec-ca-ok');
  });

  it('2b. unescapes POSIX unquoted backslashes without corrupting Windows drive paths or win32 tokenization', async () => {
    const cwd = await makeTempDir('rokbot-w48-backslash-');
    const permStore = new LocalPermissionStore({
      baseDir: path.join(cwd, 'perms'),
      defaultPermission: 'always',
    });

    // POSIX unquoted backslash unescaping
    expect(splitEnvSplitString('py\\thon3 -c "print(1)"')).toEqual(['python3', '-c', 'print(1)']);
    expect(splitEnvSplitString('\\e\\x\\e\\c -ca fake s\\h -c "echo hi"')).toEqual([
      'exec',
      '-ca',
      'fake',
      'sh',
      '-c',
      'echo hi',
    ]);
    expect(splitEnvSplitString('sh -c "echo \\"hi\\""')).toEqual(['sh', '-c', 'echo "hi"']);

    // Windows drive paths & home-relative backslash paths are preserved intact
    expect(splitEnvSplitString('C:\\Users\\alice\\repo')).toEqual(['C:\\Users\\alice\\repo']);
    expect(splitEnvSplitString('D:\\tools\\python3.exe --version')).toEqual(['D:\\tools\\python3.exe', '--version']);
    expect(splitEnvSplitString('~\\.ssh\\id_rsa')).toEqual(['~\\.ssh\\id_rsa']);

    // On win32 platform, unquoted relative backslashes are also preserved as Windows path separators
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    expect(splitEnvSplitString('C:\\Users\\alice\\repo')).toEqual(['C:\\Users\\alice\\repo']);
    expect(splitEnvSplitString('scripts\\run-tool.cmd --flag')).toEqual(['scripts\\run-tool.cmd', '--flag']);
    vi.restoreAllMocks();

    // Backslash-obfuscated shells/interpreters/wrappers are blocked
    const backslashPayloads = [
      'py\\thon3 -c "import os; open(chr(47))"',
      'n\\ode -e "require(\'fs\').readFileSync(String.fromCharCode(47,101,116,99,47,115,104,97,100,111,119))"',
      'e\\xec -ca fake p\\ython3 -c "import os; open(chr(47))"',
      's\\h -c "p\\ython3 -c \\"import os; open(chr(47))\\""',
    ];
    for (const payload of backslashPayloads) {
      expect(() => assertSafeShellCommand({ command: payload, cwd })).toThrow(SensitivePathError);
      await expect(
        executeLocalCommand({ command: 'sh', args: ['-c', payload], cwd }, { permissionStore: permStore }),
      ).rejects.toBeInstanceOf(SensitivePathError);
    }

    // Benign Windows path literal in shell command is not corrupted or falsely rejected
    expect(() => assertSafeShellCommand({ command: 'echo C:\\Users\\alice\\repo', cwd })).not.toThrow();
  });

  it('2c. unwraps attached env -S<value> across unwrapWrapperCommand, assertSafeShellCommand, and executeLocalCommand', async () => {
    const cwd = await makeTempDir('rokbot-w48-envs-');
    const permStore = new LocalPermissionStore({
      baseDir: path.join(cwd, 'perms'),
      defaultPermission: 'always',
    });
    const evilPsB64 = encodePsUtf16Le('Get-Content ~/.ssh/id_rsa');

    expect(unwrapWrapperCommand('env', ['-Spython3 -c "print(1)"'])).toEqual({
      command: 'python3',
      execBase: 'python3',
      args: ['-c', 'print(1)'],
    });
    expect(unwrapWrapperCommand('env', ['-SFOO=1 py\\thon3 -c "print(1)"'])).toEqual({
      command: 'python3',
      execBase: 'python3',
      args: ['-c', 'print(1)'],
    });

    await expect(
      executeLocalCommand(
        {
          command: 'env',
          args: ['-Snode -e "require(\'fs\').readFileSync(String.fromCharCode(47,101,116,99,47,115,104,97,100,111,119))"'],
          cwd,
        },
        { permissionStore: permStore },
      ),
    ).rejects.toBeInstanceOf(SensitivePathError);

    await expect(
      executeLocalCommand(
        {
          command: 'sh',
          args: ['-c', `env -S'py\\thon3 -c "import os; open(chr(47))"'`],
          cwd,
        },
        { permissionStore: permStore },
      ),
    ).rejects.toBeInstanceOf(SensitivePathError);

    expect(() =>
      assertSafeShellCommand({ command: `env -S'sh -c "pwsh -ec ${evilPsB64}"'`, cwd }),
    ).toThrow(SensitivePathError);

    // Benign attached env -S continues to succeed
    const okEnvS = await executeLocalCommand(
      {
        command: 'env',
        args: [`-S${process.execPath} -e "process.stdout.write('attached-env-s-ok')"`],
        cwd,
      },
      { permissionStore: permStore },
    );
    expect(okEnvS.exitCode).toBe(0);
    expect(okEnvS.stdout).toBe('attached-env-s-ok');
  });
});
