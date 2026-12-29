import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readImageDimensions } from '../../kernel/engine/image-context.js';
import { uuid } from '../../util/ids.js';
import type { FileCaptureRequest, PlatformContext, PlatformDriver } from './platform.js';
import type { HostOsDriver, HostScreenshotOutput } from './types.js';

export function fileCaptureOutput(
  bytes: Buffer,
  { format, display, targetW, targetH }: FileCaptureRequest,
): HostScreenshotOutput {
  const dims = readImageDimensions(bytes);
  return {
    bytes,
    contentType: format === 'jpeg' ? 'image/jpeg' : 'image/png',
    width: dims?.width ?? targetW,
    height: dims?.height ?? targetH,
    logicalWidth: display.width,
    logicalHeight: display.height,
    scaleFactor: display.scaleFactor,
    displayId: display.id,
  };
}

export function createScreenshotTools(
  platform: NodeJS.Platform,
  driver: PlatformDriver | undefined,
  { getCapabilities, readFileAsync }: PlatformContext,
  getDisplays: HostOsDriver['getDisplays'],
  rmFile: (file: string) => void,
): Required<Pick<HostOsDriver, 'screenshot' | 'cropAndScaleImage'>> {
  const screenshot: HostOsDriver['screenshot'] = async (opts = {}) => {
    const caps = getCapabilities(true);
    if (!caps.available) {
      throw new Error('Host screenshot is unavailable on this machine (headless/disabled)');
    }
    const format: 'png' | 'jpeg' = opts.format === 'jpeg' ? 'jpeg' : 'png';
    const quality =
      typeof opts.quality === 'number' && Number.isFinite(opts.quality)
        ? Math.min(100, Math.max(10, Math.round(opts.quality)))
        : 85;
    const scale =
      typeof opts.scale === 'number' && Number.isFinite(opts.scale) && opts.scale > 0 && opts.scale <= 1
        ? opts.scale
        : 1;

    const displays = await getDisplays();
    const display =
      (opts.displayId ? displays.find((d) => d.id === opts.displayId || d.name === opts.displayId) : undefined) ??
      displays.find((d) => d.isPrimary) ??
      displays[0]!;

    const request = { caps, opts, format, quality, scale, display };
    // The native path avoids allocating a temporary file entirely.
    if (driver?.captureNative) {
      const native = await driver.captureNative(request);
      if (native) return native;
    }

    const ext = format === 'jpeg' ? 'jpg' : 'png';
    const tmpFile = path.join(os.tmpdir(), `rokbot-host-shot-${uuid()}.${ext}`);
    const baseW = Math.max(1, Math.round(display.width * scale));
    const baseH = Math.max(1, Math.round(display.height * scale));
    const longest = Math.max(baseW, baseH);
    const capScale = !opts.crop && !opts.targetWidth && scale === 1 && longest > 1440 ? 1440 / longest : 1;
    const targetW = Math.max(1, Math.round(baseW * capScale));
    const targetH = Math.max(1, Math.round(baseH * capScale));

    try {
      if (!driver) throw new Error(`Host screenshot not supported on platform: ${platform}`);
      return await driver.capture({ ...request, tmpFile, targetW, targetH });
    } finally {
      rmFile(tmpFile);
    }
  };

  const cropAndScaleImage: NonNullable<HostOsDriver['cropAndScaleImage']> = async (
    bytes, mimeType, crop, sourceLogical, opts = {},
  ) => {
    const outFormat: 'png' | 'jpeg' = opts.format === 'jpeg' ? 'jpeg' : 'png';
    const quality =
      typeof opts.quality === 'number' && Number.isFinite(opts.quality)
        ? Math.min(100, Math.max(10, Math.round(opts.quality)))
        : 85;
    const rawDims = readImageDimensions(bytes);
    const srcW = rawDims?.width ?? sourceLogical.width;
    const srcH = rawDims?.height ?? sourceLogical.height;
    const scaleX = srcW / Math.max(1, sourceLogical.width);
    const scaleY = srcH / Math.max(1, sourceLogical.height);
    const cx = Math.max(0, Math.min(srcW - 1, Math.round(crop.x * scaleX)));
    const cy = Math.max(0, Math.min(srcH - 1, Math.round(crop.y * scaleY)));
    const cw = Math.max(1, Math.min(srcW - cx, Math.round(crop.width * scaleX)));
    const ch = Math.max(1, Math.min(srcH - cy, Math.round(crop.height * scaleY)));
    const targetW = Math.max(1, Math.min(2560, Math.round(opts.targetWidth ?? Math.max(cw, 1024))));
    const targetH = Math.max(1, Math.round((ch / Math.max(1, cw)) * targetW));
    const caps = getCapabilities(true);
    const ext = outFormat === 'jpeg' ? 'jpg' : 'png';
    const tmpIn = path.join(os.tmpdir(), `rokbot-zoom-in-${uuid()}.${mimeType.includes('jpeg') ? 'jpg' : 'png'}`);
    const tmpOut = path.join(os.tmpdir(), `rokbot-zoom-out-${uuid()}.${ext}`);

    if (driver?.cropImage?.available(caps)) {
      try {
        await fs.promises.writeFile(tmpIn, bytes);
        await driver.cropImage.run({ caps, tmpIn, tmpOut, cx, cy, cw, ch, targetW, targetH, outFormat, quality });
        const outBytes = await readFileAsync(tmpOut);
        const outDims = readImageDimensions(outBytes);
        return {
          bytes: outBytes,
          contentType: outFormat === 'jpeg' ? 'image/jpeg' : 'image/png',
          width: outDims?.width ?? targetW,
          height: outDims?.height ?? targetH,
          cropApplied: true,
        };
      } catch {
        // fallback below
      } finally {
        rmFile(tmpIn);
        rmFile(tmpOut);
      }
    }

    return {
      bytes,
      contentType: mimeType,
      width: srcW,
      height: srcH,
      cropApplied: false,
    };
  };

  return { screenshot, cropAndScaleImage };
}
