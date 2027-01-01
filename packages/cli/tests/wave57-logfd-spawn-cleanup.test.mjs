import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { mock } from 'node:test';
import { startNativeHost } from '../src/lib/host-runtime.mjs';
import { installExternalTailcat, startExternalTailcat, tailcatPaths } from '../src/tailcat/manager.mjs';

function forceEmptyExecPath() {
  const origDesc = Object.getOwnPropertyDescriptor(process, 'execPath');
  Object.defineProperty(process, 'execPath', { value: '', configurable: true });
  return () => {
    if (origDesc) Object.defineProperty(process, 'execPath', origDesc);
  };
}

test('startNativeHost closes logFd in finally when spawn throws synchronously', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w57-native-logfd-'));
  const entry = path.join(home, 'host', 'dist', 'cli.standalone.mjs');
  fs.mkdirSync(path.dirname(entry), { recursive: true });
  fs.writeFileSync(entry, '// dummy native host\n', 'utf8');

  const expectedLogPath = path.join(home, 'logs', 'host.log');
  let openedFd = -1;
  const closedFds = [];
  let restoreExecPath = null;

  const origOpenSync = fs.openSync.bind(fs);
  const origCloseSync = fs.closeSync.bind(fs);
  const openMock = mock.method(fs, 'openSync', (filePath, flags, mode) => {
    const fd = origOpenSync(filePath, flags, mode);
    if (filePath === expectedLogPath) {
      openedFd = fd;
      restoreExecPath = forceEmptyExecPath();
    }
    return fd;
  });
  const closeMock = mock.method(fs, 'closeSync', (fd) => {
    closedFds.push(fd);
    return origCloseSync(fd);
  });

  try {
    await assert.rejects(
      () => startNativeHost(home, { mode: 'native', port: 1 }, { wait: false }),
      (err) => err && err.code === 'ERR_INVALID_ARG_VALUE',
    );
    assert.ok(openedFd >= 0, 'logFd should have been opened before spawn failed');
    assert.ok(closedFds.includes(openedFd), 'logFd must be closed in finally when spawn throws');
    assert.throws(() => fs.fstatSync(openedFd), { code: 'EBADF' });
  } finally {
    restoreExecPath?.();
    openMock.mock.restore();
    closeMock.mock.restore();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('startNativeHost skips fs.closeSync when openSync returns negative fd', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w57-native-negfd-'));
  const entry = path.join(home, 'host', 'dist', 'cli.standalone.mjs');
  fs.mkdirSync(path.dirname(entry), { recursive: true });
  fs.writeFileSync(entry, '// dummy native host\n', 'utf8');

  const expectedLogPath = path.join(home, 'logs', 'host.log');
  const closedFds = [];
  let restoreExecPath = null;

  const origOpenSync = fs.openSync.bind(fs);
  const origCloseSync = fs.closeSync.bind(fs);
  const openMock = mock.method(fs, 'openSync', (filePath, flags, mode) => {
    if (filePath === expectedLogPath) {
      restoreExecPath = forceEmptyExecPath();
      return -1;
    }
    return origOpenSync(filePath, flags, mode);
  });
  const closeMock = mock.method(fs, 'closeSync', (fd) => {
    closedFds.push(fd);
    return origCloseSync(fd);
  });

  try {
    await assert.rejects(
      () => startNativeHost(home, { mode: 'native', port: 1 }, { wait: false }),
      (err) => err && err.code === 'ERR_INVALID_ARG_VALUE',
    );
    assert.equal(closedFds.includes(-1), false, 'must not call fs.closeSync(-1)');
  } finally {
    restoreExecPath?.();
    openMock.mock.restore();
    closeMock.mock.restore();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('startExternalTailcat closes logFd in finally when spawn throws synchronously', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w57-tailcat-logfd-'));
  const tcDir = path.join(tmpRoot, 'tailcat');
  const mockBin = path.join(tmpRoot, 'mock-tailcat');
  fs.writeFileSync(mockBin, '#!/bin/sh\nexit 0\n', 'utf8');
  fs.chmodSync(mockBin, 0o755);

  installExternalTailcat({ dir: tcDir, binaryPath: mockBin, installService: false });
  const p = tailcatPaths(tcDir);

  let openedFd = -1;
  const closedFds = [];
  let restoreExecPath = null;

  const origOpenSync = fs.openSync.bind(fs);
  const origCloseSync = fs.closeSync.bind(fs);
  const openMock = mock.method(fs, 'openSync', (filePath, flags, mode) => {
    const fd = origOpenSync(filePath, flags, mode);
    if (filePath === p.logFile) {
      openedFd = fd;
      restoreExecPath = forceEmptyExecPath();
    }
    return fd;
  });
  const closeMock = mock.method(fs, 'closeSync', (fd) => {
    closedFds.push(fd);
    return origCloseSync(fd);
  });

  try {
    await assert.rejects(
      () => startExternalTailcat({ dir: tcDir, waitMs: 500 }),
      (err) => err && err.code === 'ERR_INVALID_ARG_VALUE',
    );
    assert.ok(openedFd >= 0, 'logFd should have been opened before spawn failed');
    assert.ok(closedFds.includes(openedFd), 'logFd must be closed in finally when spawn throws');
    assert.throws(() => fs.fstatSync(openedFd), { code: 'EBADF' });
  } finally {
    restoreExecPath?.();
    openMock.mock.restore();
    closeMock.mock.restore();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('startExternalTailcat skips fs.closeSync when openSync returns negative fd', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w57-tailcat-negfd-'));
  const tcDir = path.join(tmpRoot, 'tailcat');
  const mockBin = path.join(tmpRoot, 'mock-tailcat');
  fs.writeFileSync(mockBin, '#!/bin/sh\nexit 0\n', 'utf8');
  fs.chmodSync(mockBin, 0o755);

  installExternalTailcat({ dir: tcDir, binaryPath: mockBin, installService: false });
  const p = tailcatPaths(tcDir);

  const closedFds = [];
  let restoreExecPath = null;
  const origOpenSync = fs.openSync.bind(fs);
  const origCloseSync = fs.closeSync.bind(fs);
  const openMock = mock.method(fs, 'openSync', (filePath, flags, mode) => {
    if (filePath === p.logFile) {
      restoreExecPath = forceEmptyExecPath();
      return -1;
    }
    return origOpenSync(filePath, flags, mode);
  });
  const closeMock = mock.method(fs, 'closeSync', (fd) => {
    closedFds.push(fd);
    return origCloseSync(fd);
  });

  try {
    await assert.rejects(
      () => startExternalTailcat({ dir: tcDir, waitMs: 500 }),
      (err) => err && err.code === 'ERR_INVALID_ARG_VALUE',
    );
    assert.equal(closedFds.includes(-1), false, 'must not call fs.closeSync(-1)');
  } finally {
    restoreExecPath?.();
    openMock.mock.restore();
    closeMock.mock.restore();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
