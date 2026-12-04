import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_MAX_BYTES = 200 * 1024 * 1024;
const MAX_ENTRY_BYTES = 24 * 1024 * 1024;

function normalizedKeyText(text) {
  return String(text ?? '').trim().replace(/\s+/g, ' ');
}

/** Content-addressed disk cache for voice-call turn audio (user 16 kHz WAV & assistant 24 kHz WAV). */
export class VoiceCallAudioCache {
  constructor(dataDir, { ttlMs = DEFAULT_TTL_MS, maxBytes = DEFAULT_MAX_BYTES, now = Date.now } = {}) {
    this.dir = join(dataDir, 'voice-call-audio');
    this.ttlMs = ttlMs;
    this.maxBytes = maxBytes;
    this.now = now;
    this.pruning = null;
  }

  cacheKey({ agentId, speaker, text }) {
    const raw = `${String(agentId ?? '').trim()}\0${String(speaker ?? '').trim()}\0${normalizedKeyText(text)}`;
    return createHash('sha256').update(raw).digest('hex');
  }

  entryPath(params) {
    return join(this.dir, `${this.cacheKey(params)}.wav`);
  }

  async get(params) {
    const normalized = normalizedKeyText(params?.text);
    if (!params?.agentId || !params?.speaker || !normalized) return null;
    const file = this.entryPath(params);
    let info;
    try { info = await stat(file); } catch { return null; }
    if (!info.isFile()) return null;
    if (this.now() - info.mtimeMs > this.ttlMs) {
      void unlink(file).catch(() => {});
      return null;
    }
    try { return await readFile(file); } catch { return null; }
  }

  async put(params, wavBuffer) {
    const normalized = normalizedKeyText(params?.text);
    if (!params?.agentId || !params?.speaker || !normalized) return false;
    if (!Buffer.isBuffer(wavBuffer) || wavBuffer.length <= 44 || wavBuffer.length > MAX_ENTRY_BYTES) return false;
    await mkdir(this.dir, { recursive: true });
    const file = this.entryPath(params);
    const tmp = `${file}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
    try {
      await writeFile(tmp, wavBuffer);
      await rename(tmp, file);
    } catch (error) {
      await unlink(tmp).catch(() => {});
      throw error;
    }
    void this.prune().catch(() => {});
    return true;
  }

  async prune() {
    if (this.pruning) return this.pruning;
    this.pruning = (async () => {
      let names;
      try { names = await readdir(this.dir); } catch { return; }
      const cutoff = this.now() - this.ttlMs;
      const entries = [];
      let total = 0;
      for (const name of names) {
        if (!name.endsWith('.wav')) continue;
        const file = join(this.dir, name);
        let info;
        try { info = await stat(file); } catch { continue; }
        if (!info.isFile()) continue;
        if (info.mtimeMs < cutoff) {
          await unlink(file).catch(() => {});
          continue;
        }
        total += info.size;
        entries.push({ file, size: info.size, mtimeMs: info.mtimeMs });
      }
      if (total <= this.maxBytes) return;
      entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
      for (const entry of entries) {
        if (total <= this.maxBytes) break;
        await unlink(entry.file).catch(() => {});
        total -= entry.size;
      }
    })().finally(() => { this.pruning = null; });
    return this.pruning;
  }
}
