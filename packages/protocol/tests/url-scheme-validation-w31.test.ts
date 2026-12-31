import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  ConnectPairResponseSchema,
  LinkPreviewSchema,
  httpUrlSchema,
} from '../src/index.js';

const DISALLOWED_URLS = [
  'javascript:alert(1)',
  'data:text/html,<script>alert(1)</script>',
  'file:///etc/passwd',
];

const VALID_URLS = [
  'http://127.0.0.1:18080/api',
  'https://example.com/path?query=1#hash',
];

const baseLinkPreview = {
  url: 'https://example.com/article',
  canonicalUrl: 'https://example.com/article',
  title: 'Example Article',
  description: 'A sample preview',
  siteName: 'Example',
  hostname: 'example.com',
  imageDataUrl: null,
  faviconDataUrl: null,
  fetchedAt: 1700000000000,
};

const baseConnectPairResponse = {
  deviceId: 'dev-1',
  token: 'tok-secret',
  gatewayUrl: 'https://host.example.com',
  notificationUrl: 'https://host.example.com/notifications/events',
};

describe('httpUrlSchema URL scheme validation', () => {
  it('accepts valid http: and https: URLs and rejects javascript:, data:, and file: URLs', () => {
    for (const url of VALID_URLS) {
      expect(httpUrlSchema.safeParse(url).success).toBe(true);
    }
    for (const url of DISALLOWED_URLS) {
      const res = httpUrlSchema.safeParse(url);
      expect(res.success).toBe(false);
    }
  });

  it('enforces http:/https: on LinkPreviewSchema.url and LinkPreviewSchema.canonicalUrl', () => {
    for (const url of VALID_URLS) {
      expect(
        LinkPreviewSchema.safeParse({
          ...baseLinkPreview,
          url,
          canonicalUrl: url,
        }).success,
      ).toBe(true);
    }

    for (const badUrl of DISALLOWED_URLS) {
      expect(
        LinkPreviewSchema.safeParse({
          ...baseLinkPreview,
          url: badUrl,
        }).success,
      ).toBe(false);

      expect(
        LinkPreviewSchema.safeParse({
          ...baseLinkPreview,
          canonicalUrl: badUrl,
        }).success,
      ).toBe(false);
    }
  });

  it('enforces http:/https: on ConnectPairResponseSchema.gatewayUrl and notificationUrl', () => {
    for (const url of VALID_URLS) {
      expect(
        ConnectPairResponseSchema.safeParse({
          ...baseConnectPairResponse,
          gatewayUrl: url,
          notificationUrl: url,
        }).success,
      ).toBe(true);
    }

    for (const badUrl of DISALLOWED_URLS) {
      expect(
        ConnectPairResponseSchema.safeParse({
          ...baseConnectPairResponse,
          gatewayUrl: badUrl,
        }).success,
      ).toBe(false);

      expect(
        ConnectPairResponseSchema.safeParse({
          ...baseConnectPairResponse,
          notificationUrl: badUrl,
        }).success,
      ).toBe(false);
    }
  });

  it('exports cleanly to JSON Schema via z.toJSONSchema', () => {
    const pairJson = z.toJSONSchema(ConnectPairResponseSchema, { unrepresentable: 'any' }) as {
      properties?: Record<string, { type?: string; format?: string }>;
    };
    expect(pairJson.properties?.gatewayUrl?.type).toBe('string');
    expect(pairJson.properties?.gatewayUrl?.format).toBe('uri');
    expect(pairJson.properties?.notificationUrl?.type).toBe('string');
    expect(pairJson.properties?.notificationUrl?.format).toBe('uri');

    const previewJson = z.toJSONSchema(LinkPreviewSchema, { unrepresentable: 'any' }) as {
      properties?: Record<string, { type?: string; format?: string }>;
    };
    expect(previewJson.properties?.url?.type).toBe('string');
    expect(previewJson.properties?.url?.format).toBe('uri');
    expect(previewJson.properties?.canonicalUrl?.type).toBe('string');
    expect(previewJson.properties?.canonicalUrl?.format).toBe('uri');
  });
});
