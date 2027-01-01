import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { applyRbDeltaBuffer, checkUpdateManifest, DEFAULT_CF_UPDATES_BASE } from '../src/main/updater.js';
import type { HostBridge } from '../src/main/host-bridge.js';

function makeTestDelta(base: Buffer, target: Buffer): Buffer {
  const header = Buffer.alloc(44);
  Buffer.from('RBDELTA1', 'ascii').copy(header, 0);
  header.writeBigUInt64BE(BigInt(base.length), 8);
  header.writeBigUInt64BE(BigInt(target.length), 16);
  header.writeUInt32BE(2, 24);
  const copyLen = Math.min(base.length, target.length, 10);
  const insertSlice = target.subarray(copyLen);
  const opCopy = Buffer.alloc(1 + 8 + 4);
  opCopy[0] = 0x01;
  opCopy.writeBigUInt64BE(0n, 1);
  opCopy.writeUInt32BE(copyLen, 9);
  const opInsert = Buffer.alloc(1 + 4 + insertSlice.length);
  opInsert[0] = 0x02;
  opInsert.writeUInt32BE(insertSlice.length, 1);
  insertSlice.copy(opInsert, 5);
  return zlib.gzipSync(Buffer.concat([header, opCopy, opInsert, Buffer.from([0x00])]));
}

describe('Round 33: Desktop updater update channel, CF fallback & RBDELTA1', () => {
  it('queries CF directly on default update channel and ignores legacy Host /local/updates', async () => {
    const calledUrls: string[] = [];
    let hostCalls = 0;
    const fetchMock: typeof fetch = async (input) => {
      calledUrls.push(String(input));
      return new Response(
        JSON.stringify({
          ok: true,
          version: '0.2.0',
          notarized: true,
          teamId: '33R6USA42W',
          downloadUrl: `${DEFAULT_CF_UPDATES_BASE}/latest/RokBot-mac-arm64-latest.dmg`,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const legacyHost = {
      request: async () => {
        hostCalls += 1;
        return {
          status: 200,
          headers: {},
          body: { ok: true, version: '1.11.5', downloadUrl: 'https://legacy.invalid/app.dmg' },
        };
      },
    } as unknown as HostBridge;

    const info = await checkUpdateManifest({
      currentVersion: '0.1.4',
      platform: 'darwin',
      hostBridge: legacyHost,
      fetchImpl: fetchMock,
    });
    expect(info.available).toBe(true);
    expect(info.latestVersion).toBe('0.2.0');
    expect(info.track).toBe('update');
    expect(hostCalls).toBe(0);
    expect(calledUrls[0]).toBe(`${DEFAULT_CF_UPDATES_BASE}/mac.json`);
  });

  it('falls back to CF manifest on stable track when Host returns 404, and respects disabled:true without fallback', async () => {
    const calledUrls: string[] = [];
    const fetchMock: typeof fetch = async (input) => {
      calledUrls.push(String(input));
      return new Response(
        JSON.stringify({
          ok: true,
          version: '0.2.0',
          notarized: true,
          teamId: '33R6USA42W',
          downloadUrl: `${DEFAULT_CF_UPDATES_BASE}/latest/RokBot-mac-arm64-latest.dmg`,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const host404 = {
      request: async () => ({ status: 404, headers: {}, body: {} }),
    } as unknown as HostBridge;

    const info = await checkUpdateManifest({
      currentVersion: '0.1.2',
      platform: 'darwin',
      track: 'stable',
      hostBridge: host404,
      fetchImpl: fetchMock,
    });
    expect(info.available).toBe(true);
    expect(info.latestVersion).toBe('0.2.0');
    expect(calledUrls[0]).toBe(`${DEFAULT_CF_UPDATES_BASE}/mac.json`);

    // Trusted Host explicitly disabled updates on stable track -> must NOT fall back to CF
    calledUrls.length = 0;
    const hostDisabled = {
      store: {
        getActiveAccountSync: () => ({ gatewayUrl: 'https://trusted-host.example.com' }),
      },
      request: async () => ({ status: 200, headers: {}, body: { ok: false, disabled: true } }),
    } as unknown as HostBridge;
    const disabledInfo = await checkUpdateManifest({
      currentVersion: '0.1.2',
      platform: 'darwin',
      track: 'stable',
      trustedHostOrigins: ['https://trusted-host.example.com'],
      hostBridge: hostDisabled,
      fetchImpl: fetchMock,
    });
    expect(disabledInfo.available).toBe(false);
    expect(calledUrls.length).toBe(0);
  });

  it('reconstructs target buffer cleanly via applyRbDeltaBuffer', async () => {
    const base = Buffer.from('ROKBOT-BASE-CONTENT-1234567890');
    const target = Buffer.from('ROKBOT-BAS-NEW-CONTENT-ABCDEF');
    const delta = makeTestDelta(base, target);
    const recon = applyRbDeltaBuffer(base, delta);
    expect(crypto.createHash('sha256').update(recon).digest('hex')).toBe(
      crypto.createHash('sha256').update(target).digest('hex'),
    );
    expect(recon.toString()).toBe(target.toString());
    void fs;
    void os;
    void path;
  });

  it('checks win.json on CF fallback for win32 and resolves exeUrl cleanly', async () => {
    const calledUrls: string[] = [];
    const fetchMock: typeof fetch = async (input) => {
      calledUrls.push(String(input));
      return new Response(
        JSON.stringify({
          ok: true,
          platform: 'win',
          arch: 'x64',
          version: '0.2.1',
          exeUrl: `${DEFAULT_CF_UPDATES_BASE}/latest/RokBot-win-x64-latest-setup.exe`,
          zipUrl: `${DEFAULT_CF_UPDATES_BASE}/latest/RokBot-win-x64-latest.zip`,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };
    const host404 = {
      request: async () => ({ status: 404, headers: {}, body: {} }),
    } as unknown as HostBridge;

    const info = await checkUpdateManifest({
      currentVersion: '0.1.2',
      platform: 'win32',
      hostBridge: host404,
      fetchImpl: fetchMock,
    });
    expect(info.available).toBe(true);
    expect(info.latestVersion).toBe('0.2.1');
    expect(calledUrls[0]).toBe(`${DEFAULT_CF_UPDATES_BASE}/win.json`);
  });

  it('forwards bilingual notesZh, notesEn, and sanitized notesByLocale from manifest', async () => {
    const dirtyMap = JSON.parse('{"__proto__":{"bad":1},"zh-CN":"中文更新","en":"English notes","ja":"日本語"}');
    const fetchMock: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          ok: true,
          platform: 'mac',
          version: '0.2.2',
          releaseNotes: 'English notes',
          releaseNotesZh: '中文更新',
          releaseNotesEn: 'English notes',
          releaseNotesByLocale: dirtyMap,
          downloadUrl: `${DEFAULT_CF_UPDATES_BASE}/latest/RokBot-mac-arm64-latest.dmg`,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    const host404 = { request: async () => ({ status: 404, headers: {}, body: {} }) } as unknown as HostBridge;

    const info = await checkUpdateManifest({
      currentVersion: '0.2.1',
      platform: 'darwin',
      hostBridge: host404,
      fetchImpl: fetchMock,
    });
    expect(info.notes).toBe('English notes');
    expect(info.notesZh).toBe('中文更新');
    expect(info.notesEn).toBe('English notes');
    expect(info.notesByLocale).toEqual({
      'zh-CN': '中文更新',
      en: 'English notes',
      ja: '日本語',
    });
  });
});
