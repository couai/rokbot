import { describe, expect, it } from 'vitest';
import { DeviceRegistrationSchema, PushConfigSchema } from '../src/index.js';

const DISALLOWED_PUSH_URLS = [
  'javascript:alert(1)',
  'file:///etc/passwd',
  'ftp://files.example.com/push',
  'data:text/html,<script>alert(1)</script>',
  'not-a-url',
];

const VALID_PUSH_URLS = [
  'https://api.day.app/secret-key/RokBot',
  'http://127.0.0.1:8080/rokbot-topic',
];

describe('Wave 63 P2 #8: PushConfigSchema enforces httpUrlSchema on URL fields', () => {
  it('accepts valid http/https URLs and omitted optional URLs', () => {
    expect(PushConfigSchema.safeParse({ provider: 'none' }).success).toBe(true);
    expect(PushConfigSchema.safeParse({ provider: 'apns', apnsToken: 'dev-tok' }).success).toBe(true);

    for (const url of VALID_PUSH_URLS) {
      expect(
        PushConfigSchema.safeParse({
          provider: 'bark',
          barkUrl: url,
        }).success,
      ).toBe(true);

      expect(
        PushConfigSchema.safeParse({
          provider: 'ntfy',
          ntfyUrl: url,
        }).success,
      ).toBe(true);

      expect(
        PushConfigSchema.safeParse({
          provider: 'unifiedpush',
          endpoint: url,
        }).success,
      ).toBe(true);

      expect(
        PushConfigSchema.safeParse({
          provider: 'webhook',
          webhookUrl: url,
        }).success,
      ).toBe(true);
    }
  });

  it('rejects javascript:, file:, ftp:, data:, and malformed URLs across barkUrl, ntfyUrl, endpoint, and webhookUrl', () => {
    const urlFields = [
      { provider: 'bark', field: 'barkUrl' },
      { provider: 'ntfy', field: 'ntfyUrl' },
      { provider: 'unifiedpush', field: 'endpoint' },
      { provider: 'webhook', field: 'webhookUrl' },
    ] as const;

    for (const { provider, field } of urlFields) {
      for (const badUrl of DISALLOWED_PUSH_URLS) {
        expect(
          PushConfigSchema.safeParse({
            provider,
            [field]: badUrl,
          }).success,
        ).toBe(false);

        expect(
          DeviceRegistrationSchema.safeParse({
            deviceId: 'dev-1',
            name: 'Phone',
            kind: 'ios',
            pushCapable: true,
            push: {
              provider,
              [field]: badUrl,
            },
          }).success,
        ).toBe(false);
      }
    }
  });
});
