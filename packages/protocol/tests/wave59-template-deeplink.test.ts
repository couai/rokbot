import { describe, expect, it } from 'vitest';
import { parseRokBotInAppUri } from '../src/index.js';

describe('Wave 59-DP P2: @rokbot/protocol template/import deep-link parsing', () => {
  it('parses rokbot:// and rokbot-local:// template/import with data, id, token, and http(s) url', () => {
    const payload = JSON.stringify({ id: 'tpl-1', name: 'Coder', description: 'Helpful bot' });
    const uri = `rokbot://template/import?data=${encodeURIComponent(payload)}`;
    expect(parseRokBotInAppUri(uri)).toEqual({
      kind: 'template-import',
      data: payload,
    });

    expect(
      parseRokBotInAppUri(
        `rokbot-local://template/import?id=tpl_2.v1&token=tok-99&url=${encodeURIComponent('https://rokbot.example/t.json')}&data=${encodeURIComponent('{"name":"B"}')}`,
      ),
    ).toEqual({
      kind: 'template-import',
      id: 'tpl_2.v1',
      token: 'tok-99',
      url: 'https://rokbot.example/t.json',
      data: '{"name":"B"}',
    });

    expect(parseRokBotInAppUri('rokbot://template-import/tpl_3?token=tok-3')).toEqual({
      kind: 'template-import',
      id: 'tpl_3',
      token: 'tok-3',
    });

    expect(parseRokBotInAppUri('rokbot://app/v1/template/import?data=%7B%22ok%22%3Atrue%7D')).toEqual({
      kind: 'template-import',
      data: '{"ok":true}',
    });
  });

  it('preserves the 2048-char max URI length cap', () => {
    const prefix = 'rokbot://template/import?data=';
    const exact = prefix + 'a'.repeat(2048 - prefix.length);
    const over = prefix + 'a'.repeat(2049 - prefix.length);
    expect(exact.length).toBe(2048);
    expect(over.length).toBe(2049);

    expect(parseRokBotInAppUri(exact)).toEqual({
      kind: 'template-import',
      data: 'a'.repeat(2048 - prefix.length),
    });
    expect(parseRokBotInAppUri(over)).toBeNull();
  });

  it('rejects missing params, unsafe URLs, traversal, invalid IDs, and control characters', () => {
    const invalid = [
      'rokbot://template/import',
      'rokbot://template/import?data=%20%20',
      'rokbot://template/import?url=javascript:alert(1)',
      'rokbot://template/import?url=file:///etc/passwd',
      'rokbot://template/import?id=..',
      'rokbot://template/import?id=a%2Fb',
      'rokbot://template/import?id=a%5Cb',
      'rokbot://template/import?id=bad$id',
      `rokbot://template/import?id=${'a'.repeat(257)}`,
      'rokbot://template/import/%2e%2e',
      'rokbot://template/import/%ZZ',
      'rokbot://template/import?data=ok%00bad',
      'rokbot://template/import?token=tok%0a1',
      'rokbot://template/import?url=https://example.com%0d',
      'rokbot://template/import?id=tpl%1f1',
    ];

    for (const uri of invalid) {
      expect(parseRokBotInAppUri(uri)).toBeNull();
    }
  });
});
