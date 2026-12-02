import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createAttachmentHandlers } from '../clients/desktop/attachments.mjs';
import { setLocaleSource } from '../clients/desktop/i18n.mjs';

setLocaleSource(() => 'en');

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);
const pngDataUrl = `data:image/png;base64,${PNG.toString('base64')}`;

// A nativeImage stand-in: remembers the bytes it was built from and the size it reports.
function fakeNativeImage() {
  const created = [];
  return {
    created,
    createFromDataURL: url => created.push(['data', url]) && imageFrom(PNG),
    createFromBuffer: bytes => created.push(['buffer', bytes]) && imageFrom(bytes),
  };
}
function imageFrom(bytes) {
  return {
    bytes,
    isEmpty: () => !bytes || bytes.length === 0,
    getSize: () => ({ width: 1, height: 1 }),
    toDataURL: () => `data:image/png;base64,${Buffer.from(bytes).toString('base64')}`,
  };
}

test('copyAttachmentImage writes a drawn data: URL to the OS clipboard', async () => {
  const nativeImage = fakeNativeImage();
  const written = [];
  const clipboard = { writeImage: image => written.push(image) };
  const f = createAttachmentHandlers({ command: async () => { throw new Error('no Host'); }, clipboard, nativeImage });
  assert.equal(await f.copyAttachmentImage({ dataUrl: pngDataUrl, suggestedName: 'a.png' }), true);
  assert.equal(written.length, 1);
  assert.deepEqual(nativeImage.created[0], ['data', pngDataUrl]);
  assert.deepEqual(Buffer.from(written[0].bytes), PNG);
});

test('copyAttachmentImage reads a staged draft and an empty image is refused', async () => {
  const nativeImage = fakeNativeImage();
  const written = [];
  const clipboard = { writeImage: image => written.push(image) };
  const withStaged = (name, read) => read({ async read(buffer, start, length) {
    PNG.copy(buffer, start, 0, Math.min(length, PNG.length)); return { bytesRead: Math.min(length, PNG.length) };
  } }, PNG.length);
  const f = createAttachmentHandlers({ command: async () => { throw new Error('no Host'); }, withStaged, clipboard, nativeImage });
  assert.equal(await f.copyAttachmentImage({ path: '/staged/a.png', suggestedName: 'a.png' }), true);
  assert.deepEqual(Buffer.from(written[0].bytes), PNG);

  const empty = { writeImage: image => written.push(image) };
  const g = createAttachmentHandlers({ command: async () => null, clipboard: empty, nativeImage });
  assert.equal(await g.copyAttachmentImage({ path: '/remote/empty.png', suggestedName: 'e.png' }), false);
});

test('copyAttachmentImage returns false when the clipboard is unavailable', async () => {
  const f = createAttachmentHandlers({ command: async () => null });
  assert.equal(await f.copyAttachmentImage({ dataUrl: pngDataUrl }), false);
});

test('saveImageData writes decoded bytes to the chosen destination with a safe name', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'rokbot-save-image-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let chosen;
  const f = createAttachmentHandlers({
    command: async () => { throw new Error('no Host'); },
    chooseDestination: async name => (chosen = name, path.join(dir, name)),
    showDownloadError: async () => {},
  });
  // chooseDestination field name check
  const saved = await f.saveImageData({ dataUrl: pngDataUrl, suggestedName: 'Picture.png' });
  assert.equal(saved, true);
  assert.equal(chosen, 'Picture.png');
  assert.deepEqual(await readFile(path.join(dir, 'Picture.png')), PNG);

  // an explicit extension that differs from the MIME is normalised
  const saved2 = await f.saveImageData({ dataUrl: pngDataUrl, suggestedName: 'shot.jpeg' });
  assert.equal(saved2, true);
  assert.deepEqual(await readFile(path.join(dir, 'shot.png')), PNG);
});

test('saveImageData rejects non-image data URLs and cancelled dialogs', async () => {
  let errorShown = 0;
  const f = createAttachmentHandlers({
    command: async () => null,
    chooseDestination: async () => null,
    showDownloadError: async () => { errorShown++; },
  });
  assert.equal(await f.saveImageData({ dataUrl: 'data:text/plain;base64,QQ==' }), false);
  assert.equal(errorShown, 0);
  assert.equal(await f.saveImageData({ dataUrl: pngDataUrl, suggestedName: 'a.png' }), false);
});

test('saveImageData decodes a webp data URL with the right extension', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'rokbot-save-webp-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let chosen;
  const webp = Buffer.from('RIFFxxxxWEBPbytes');
  const url = `data:image/webp;base64,${webp.toString('base64')}`;
  const f = createAttachmentHandlers({
    command: async () => null,
    chooseDestination: async name => (chosen = name, path.join(dir, name)),
    showDownloadError: async () => {},
  });
  assert.equal(await f.saveImageData({ dataUrl: url, suggestedName: 'x.webp' }), true);
  assert.equal(chosen, 'x.webp');
  assert.deepEqual(await readFile(path.join(dir, 'x.webp')), webp);
});
