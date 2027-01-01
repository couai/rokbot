import { describe, expect, it } from 'vitest';
import { formatNotificationBannerBody, stripMarkdownForPreview } from '@/lib/i18n';

describe('Web notification banner Markdown stripping', () => {
  it('strips inline and block Markdown while preserving readable text and link labels', () => {
    const raw = '### **发布完成**\n- 状态：`OK` *已验证*\n- 查看 [运行日志](https://example.com/run/42)';
    expect(formatNotificationBannerBody(raw)).toBe('发布完成 状态：OK 已验证 查看 运行日志');
    expect(stripMarkdownForPreview(raw)).toBe('发布完成 状态：OK 已验证 查看 运行日志');
  });

  it('handles 200-char truncated Markdown markers and intraword underscores cleanly', () => {
    expect(formatNotificationBannerBody('<think>思考中</think>正在构建：**生产包')).toBe('正在构建：生产包');
    expect(formatNotificationBannerBody('执行 `vitest run')).toBe('执行 vitest run');
    expect(formatNotificationBannerBody('```ts\nexport const ready = true')).toBe('export const ready = true');
    expect(formatNotificationBannerBody('点击 [查看报告](https://example.com/long/url')).toBe('点击 查看报告');
    expect(formatNotificationBannerBody('检查完成 **')).toBe('检查完成');
    expect(formatNotificationBannerBody('MIMO_TOKEN a__b__c 2 * 3 = 6')).toBe('MIMO_TOKEN a__b__c 2 * 3 = 6');
    expect(formatNotificationBannerBody('[image]')).toBe('[image]');
    expect(formatNotificationBannerBody('<think>hidden</think>', '新消息')).toBe('新消息');
  });
});
