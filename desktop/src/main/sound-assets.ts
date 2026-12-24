import fs from 'node:fs/promises';
import path from 'node:path';
import type { SoundName } from '../shared/desktop-bridge.js';

export const BUILTIN_SOUND_NAMES: ReadonlySet<SoundName> = new Set([
  'ping-1-open-blip',
  'ping-2-tick',
  'ping-3-double-tick',
  'ping-4-chime-a',
  'ping-5-chime-b',
]);

export const VALID_SOUND_NAMES: ReadonlySet<SoundName> = new Set([
  ...BUILTIN_SOUND_NAMES,
  'custom',
]);

export const CUSTOM_SOUND_EXTENSIONS = ['wav', 'mp3', 'm4a', 'ogg', 'flac', 'aac', 'aiff'] as const;

export function mimeTypeForAudioPath(filePath: string): string {
  const ext = path.extname(filePath).slice(1).toLowerCase();
  switch (ext) {
    case 'mp3':
      return 'audio/mpeg';
    case 'm4a':
    case 'aac':
      return 'audio/mp4';
    case 'ogg':
      return 'audio/ogg';
    case 'flac':
      return 'audio/flac';
    case 'aiff':
      return 'audio/aiff';
    case 'wav':
    default:
      return 'audio/wav';
  }
}

export async function readAudioFileAsDataUrl(filePath: string): Promise<string> {
  const buf = await fs.readFile(filePath);
  const mime = mimeTypeForAudioPath(filePath);
  return `data:${mime};base64,${buf.toString('base64')}`;
}

export function resolveSoundAssetPath(soundsDir: string, name: SoundName): string {
  if (!BUILTIN_SOUND_NAMES.has(name)) {
    throw new Error(`Unknown built-in notification sound: ${String(name)}`);
  }
  return path.join(soundsDir, `${name}.wav`);
}

/**
 * Rewrites Electron ASAR paths (`.../app.asar/assets/...`) to `.../app.asar.unpacked/assets/...`
 * so external OS players (`afplay`, `powershell`, `paplay`, `aplay`) can open them cleanly.
 */
export function resolveUnpackedSoundAssetPath(soundsDir: string, name: SoundName): string {
  const p = resolveSoundAssetPath(soundsDir, name);
  const asarMarker = `${path.sep}app.asar${path.sep}`;
  if (p.includes(asarMarker) && !p.includes(`${path.sep}app.asar.unpacked${path.sep}`)) {
    return p.replace(asarMarker, `${path.sep}app.asar.unpacked${path.sep}`);
  }
  return p;
}

export async function readSoundBase64(soundsDir: string, name: SoundName): Promise<string> {
  const filePath = resolveSoundAssetPath(soundsDir, name);
  const buf = await fs.readFile(filePath);
  return buf.toString('base64');
}
