import { describe, expect, it } from 'vitest';
import {
  formatFriendlyPluginLinkLabel,
  linkifyBarePluginPaths,
} from '../src/components/chat/MarkdownContent';
import type { ActivePluginDeepLinkRule } from '../src/lib/plugin-deeplink';

const agyRule: ActivePluginDeepLinkRule = {
  pluginId: 'agy-remote',
  pathPrefix: '/plugins/agy-remote',
  openMode: 'workbench',
  workbenchTabId: 'agy-remote',
  title: { zh: '反重力远程', en: 'Antigravity Remote' },
  icon: 'rocket',
};

describe('plugin rich link formatting and bare path linkification', () => {
  it('formats friendly agy-remote conversation labels in zh and en', () => {
    const path = '/plugins/agy-remote/c/94e2d042-6c1a-43b6-89ac-b7a47e7764d1';
    expect(formatFriendlyPluginLinkLabel(agyRule, path, 'zh')).toBe('反重力远程 · 94e2d042');
    expect(formatFriendlyPluginLinkLabel(agyRule, path, 'en')).toBe('Antigravity Remote · 94e2d042');
  });

  it('linkifies bare plugin paths outside fenced code blocks and existing markdown links', () => {
    const md = [
      '远程任务页 /plugins/agy-remote/c/94e2d042-6c1a-43b6-89ac-b7a47e7764d1。',
      '已有链接 [查看](/plugins/agy-remote/c/94e2d042-6c1a-43b6-89ac-b7a47e7764d1)',
      '```txt',
      '/plugins/agy-remote/c/94e2d042-6c1a-43b6-89ac-b7a47e7764d1',
      '```',
      '行内代码 `/plugins/agy-remote/c/94e2d042-6c1a-43b6-89ac-b7a47e7764d1`',
    ].join('\n');

    const out = linkifyBarePluginPaths(md, [agyRule], 'zh');
    expect(out).toContain(
      '远程任务页 [反重力远程 · 94e2d042](/plugins/agy-remote/c/94e2d042-6c1a-43b6-89ac-b7a47e7764d1)。',
    );
    expect(out).toContain('已有链接 [查看](/plugins/agy-remote/c/94e2d042-6c1a-43b6-89ac-b7a47e7764d1)');
    expect(out).toContain('```txt\n/plugins/agy-remote/c/94e2d042-6c1a-43b6-89ac-b7a47e7764d1\n```');
    expect(out).toContain('行内代码 `/plugins/agy-remote/c/94e2d042-6c1a-43b6-89ac-b7a47e7764d1`');
  });

  it('leaves plugin paths untouched when plugin is disabled (empty rules)', () => {
    const md = '远程任务页 /plugins/agy-remote/c/94e2d042-6c1a-43b6-89ac-b7a47e7764d1';
    expect(linkifyBarePluginPaths(md, [], 'zh')).toBe(md);
  });
});
