import { describe, expect, it } from 'vitest';
import { formatNotificationBannerBody } from '@rokbot/protocol';
import { NotificationDecider } from '../src/main/notifications.js';

describe('Desktop notification Markdown stripping', () => {
  it('strips Markdown syntax in NotificationDecider.decide and evaluateHostEvent', () => {
    const decider = new NotificationDecider({
      nowFn: () => 1_700_000_000_000,
      isWindowFocusedFn: () => false,
    });

    const direct = decider.decide({
      kind: 'reply',
      agentId: 'bot-1',
      messageId: 'm-1',
      title: 'Deploy Bot',
      body: '### **部署成功**\n- 环境：`prod` *已就绪*\n- 查看 [日志](https://example.com/logs)',
    });
    expect(direct?.body).toBe('部署成功 环境：prod 已就绪 查看 日志');

    const sseDecisions = decider.evaluateHostEvent('notifications', {
      id: 'evt-1',
      event: 'notification',
      payload: {
        id: 'notif-1',
        type: 'reply',
        agentId: 'bot-1',
        agentName: 'Deploy Bot',
        title: 'Deploy Bot',
        body: '<think>reasoning</think>```ts\nconst ok = true;\n```\n点击 [详情](https://example.com/a',
        createdAtMs: 1_700_000_000_000,
      },
    });
    expect(sseDecisions).toHaveLength(1);
    expect(sseDecisions[0]?.body).toBe('const ok = true; 点击 详情');
  });

  it('handles 200-char truncated Markdown, intraword underscores, and media placeholders safely', () => {
    expect(formatNotificationBannerBody('任务完成：**正在同步生产节点')).toBe('任务完成：正在同步生产节点');
    expect(formatNotificationBannerBody('运行 `pnpm test')).toBe('运行 pnpm test');
    expect(formatNotificationBannerBody('代码：\n```ts\nconst x = 1')).toBe('代码： const x = 1');
    expect(formatNotificationBannerBody('MIMO_TOKEN a__b__c 2 * 3 = 6')).toBe('MIMO_TOKEN a__b__c 2 * 3 = 6');
    expect(formatNotificationBannerBody('[image]')).toBe('[image]');
    expect(formatNotificationBannerBody('<think>only internal</think>', 'fallback')).toBe('fallback');
  });
});
