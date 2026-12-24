import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import {
  LightboxModal,
  dedupeBatchFilename,
  downloadImagesDirectly,
} from '@/components/chat/LightboxModal';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';
import { BrowserTransport } from '@/transport/browser-transport';

const DATA_IMG_1 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const DATA_IMG_2 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const DATA_IMG_3 = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=';

describe('r59 direct multi-image batch download without zip', () => {
  beforeEach(() => {
    useUiStore.setState({ lightbox: null, toasts: [] });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('dedupeBatchFilename sanitizes paths and deduplicates colliding names', () => {
    const used = new Set<string>();
    expect(dedupeBatchFilename('folder/shot.png', used, 0)).toBe('shot.png');
    expect(dedupeBatchFilename('shot.png', used, 1)).toBe('shot-2.png');
    expect(dedupeBatchFilename('..', used, 2)).toBe('image-3.png');
    expect(dedupeBatchFilename('bad:name?.jpg', used, 3)).toBe('bad_name_.jpg');
  });

  it('downloadImagesDirectly saves all images individually via transport.saveFiles', async () => {
    const saveFilesSpy = vi.fn(async (files: Array<{ defaultName: string; data: Uint8Array; mimeType?: string }>) => ({
      count: files.length,
      dirPath: '/tmp/downloads',
    }));
    const origSaveFiles = api.transport.saveFiles;
    api.transport.saveFiles = saveFilesSpy;
    try {
      const progress: Array<[number, number]> = [];
      const res = await downloadImagesDirectly(
        [
          { src: DATA_IMG_1, name: 'photo.png' },
          { src: DATA_IMG_2, name: 'photo.png' },
          { src: DATA_IMG_3, name: 'photo.jpg' },
        ],
        (done, total) => progress.push([done, total]),
      );
      expect(res).toEqual({ count: 3, dirPath: '/tmp/downloads' });
      expect(saveFilesSpy).toHaveBeenCalledTimes(1);
      expect(saveFilesSpy.mock.calls[0]![0].map((f) => f.defaultName)).toEqual([
        'photo.png',
        'photo-2.png',
        'photo.jpg',
      ]);
      expect(progress).toEqual([
        [1, 3],
        [2, 3],
        [3, 3],
      ]);
    } finally {
      api.transport.saveFiles = origSaveFiles;
    }
  });

  it('BrowserTransport.saveFiles triggers separate downloads with unique filenames', async () => {
    const transport = new BrowserTransport();
    const saveOneSpy = vi.spyOn(transport, 'saveFile').mockImplementation(async (name) => name);
    const prevCreate = URL.createObjectURL;
    if (typeof URL.createObjectURL !== 'function') {
      Object.defineProperty(URL, 'createObjectURL', { value: () => 'blob:mock', configurable: true });
    }
    try {
      const res = await transport.saveFiles([
        { defaultName: 'pic.png', data: new Uint8Array([1, 2, 3]), mimeType: 'image/png' },
        { defaultName: 'pic.png', data: new Uint8Array([4, 5, 6]), mimeType: 'image/png' },
      ]);
      expect(res).toEqual({ count: 2 });
      expect(saveOneSpy).toHaveBeenNthCalledWith(1, 'pic.png', expect.any(Uint8Array), 'image/png');
      expect(saveOneSpy).toHaveBeenNthCalledWith(2, 'pic-2.png', expect.any(Uint8Array), 'image/png');
    } finally {
      if (prevCreate !== undefined) {
        Object.defineProperty(URL, 'createObjectURL', { value: prevCreate, configurable: true });
      }
    }
  });

  it('LightboxModal supports select mode, select-all, download-selected, and download-all while preserving ZIP', async () => {
    const saveFilesSpy = vi.fn(async (files: Array<{ defaultName: string }>) => ({
      count: files.length,
    }));
    const origSaveFiles = api.transport.saveFiles;
    api.transport.saveFiles = saveFilesSpy;
    try {
      useUiStore.getState().openLightbox(
        [
          { id: '1', src: DATA_IMG_1, name: 'one.png' },
          { id: '2', src: DATA_IMG_2, name: 'two.png' },
          { id: '3', src: DATA_IMG_3, name: 'three.jpg' },
        ],
        0,
      );

      render(<LightboxModal />);

      expect(screen.getByTestId('lightbox-download-all-btn')).toBeTruthy();
      expect(screen.getByTestId('lightbox-zip-btn')).toBeTruthy();

      fireEvent.click(screen.getByTestId('lightbox-select-toggle-btn'));
      expect(screen.getByTestId('lightbox-batch-bar')).toBeTruthy();

      // Toggle second thumbnail so 2 images are selected (0 and 1)
      fireEvent.click(screen.getByTestId('lightbox-thumb-1'));
      fireEvent.click(screen.getByTestId('lightbox-download-selected-btn'));
      await waitFor(() => expect(saveFilesSpy).toHaveBeenCalledTimes(1));
      expect(saveFilesSpy.mock.calls[0]![0].map((f) => f.defaultName)).toEqual(['one.png', 'two.png']);

      // Re-open select mode, click select-all, then download-all
      fireEvent.click(screen.getByTestId('lightbox-select-toggle-btn'));
      fireEvent.click(screen.getByTestId('lightbox-select-all-btn'));
      fireEvent.click(screen.getByTestId('lightbox-download-selected-btn'));
      await waitFor(() => expect(saveFilesSpy).toHaveBeenCalledTimes(2));
      expect(saveFilesSpy.mock.calls[1]![0].map((f) => f.defaultName)).toEqual([
        'one.png',
        'two.png',
        'three.jpg',
      ]);
    } finally {
      api.transport.saveFiles = origSaveFiles;
    }
  });
});
