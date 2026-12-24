import { describe, expect, it } from 'vitest';
import { extractPreviewableUrls } from '@/components/chat/TranscriptEntryCard';

describe('Round 36: Standalone-only link preview extraction', () => {
  it('skips inline markdown links and bare URLs embedded in prose sentences', () => {
    const prose = '审核那边过了四天了：去[公众号后台](https://mp.weixin.qq.com)、[微信支付商户平台](https://pay.weixin.qq.com)、[腾讯云短信控制台](https://console.cloud.tencent.com)看一眼。';
    expect(extractPreviewableUrls(prose)).toEqual([]);
    expect(extractPreviewableUrls('打开 https://example.com/guide 查看详情')).toEqual([]);
  });

  it('extracts standalone URL lines, angle autolinks, self markdown links, and lone markdown links', () => {
    expect(extractPreviewableUrls('参考：\nhttps://github.com/openai/openai-node')).toEqual([
      'https://github.com/openai/openai-node',
    ]);
    expect(extractPreviewableUrls('<https://example.org/a>')).toEqual(['https://example.org/a']);
    expect(extractPreviewableUrls('[https://example.org/b](https://example.org/b)')).toEqual([
      'https://example.org/b',
    ]);
    expect(extractPreviewableUrls('[公众号后台](https://mp.weixin.qq.com/)')).toEqual([
      'https://mp.weixin.qq.com/',
    ]);
  });
});
